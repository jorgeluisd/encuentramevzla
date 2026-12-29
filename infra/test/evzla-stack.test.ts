import { execFileSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../lib/app.js";

const infraDir = fileURLToPath(new URL("..", import.meta.url));
const MAIL_FROM = "Evzla Test <no-reply@example.com>";
const BUDGET_EMAIL = "budget@example.com";
const baseContext = {
  account: "111111111111",
  rdsClientSgId: "sg-0572bad681b9d656f",
  openNextPath: "test/fixtures/web/.open-next",
  customDomain: false,
  mailFrom: MAIL_FROM,
  budgetEmail: BUDGET_EMAIL,
};

function synth(context: Record<string, unknown> = {}) {
  const app = new App({ context: { ...baseContext, ...context } });
  return buildApp(app, infraDir);
}

type Resource = { Type: string; Properties: Record<string, unknown> };

let template: Template;
let resources: Record<string, Resource>;

function functionsWithEnv(key: string): Resource[] {
  return Object.values(resources).filter(
    (r) =>
      r.Type === "AWS::Lambda::Function" &&
      key in ((r.Properties.Environment as { Variables?: object } | undefined)?.Variables ?? {}),
  );
}

function serverFunction(): Resource {
  const [fn] = functionsWithEnv("EVZLA_DB_SECRET_ADMIN");
  if (!fn) throw new Error("server function not found");
  return fn;
}

beforeAll(() => {
  template = Template.fromStack(synth().evzla);
  resources = template.toJSON().Resources as Record<string, Resource>;
});

describe("EvzlaStack", () => {
  // Lambda retira nodejs22.x (sin parches desde 2027-05-30): ninguna función del stack puede quedar en 22.
  it("runs every Node.js Lambda function of the stack on nodejs24.x", () => {
    const runtimes = Object.values(resources)
      .filter((r) => r.Type === "AWS::Lambda::Function")
      .map((r) => String(r.Properties.Runtime))
      .filter((runtime) => runtime.startsWith("nodejs"));
    expect(runtimes.length).toBeGreaterThanOrEqual(5);
    expect(new Set(runtimes)).toEqual(new Set(["nodejs24.x"]));
  });

  it("runs the server on Node 24 arm64, 1024 MB, 60 s inside the private subnets with the RDS client SG", () => {
    expect(serverFunction().Properties).toMatchObject({
      Runtime: "nodejs24.x",
      Architectures: ["arm64"],
      MemorySize: 1024,
      Timeout: 60,
      ReservedConcurrentExecutions: 20,
      VpcConfig: {
        SubnetIds: ["subnet-055b4e1a319f98fd1", "subnet-02cd7bc900352026e"],
        SecurityGroupIds: ["sg-0572bad681b9d656f"],
      },
    });
  });

  it("never creates or mutates VPC/security-group/RDS resources", () => {
    const types = new Set(Object.values(resources).map((r) => r.Type));
    for (const forbidden of [
      "AWS::EC2::SecurityGroup",
      "AWS::EC2::SecurityGroupIngress",
      "AWS::EC2::SecurityGroupEgress",
      "AWS::EC2::VPC",
      "AWS::EC2::Subnet",
      "AWS::RDS::DBInstance",
    ]) {
      expect(types.has(forbidden)).toBe(false);
    }
  });

  it("passes secret names, Cognito ids, uploads bucket and mail sender to the server", () => {
    const env = (serverFunction().Properties.Environment as { Variables: Record<string, unknown> }).Variables;
    expect(env).toMatchObject({
      EVZLA_DB_SECRET_ADMIN: "evzla/db/admin",
      EVZLA_DB_SECRET_PUBLIC: "evzla/db/public",
      EVZLA_APP_SECRET: "evzla/app",
      MAIL_FROM,
      NODE_EXTRA_CA_CERTS: "/var/runtime/ca-cert.pem",
    });
    for (const key of [
      "COGNITO_USER_POOL_ID",
      "COGNITO_CLIENT_ID",
      "EVZLA_UPLOADS_BUCKET",
      "CACHE_BUCKET_NAME",
      "REVALIDATION_QUEUE_URL",
      "CACHE_DYNAMO_TABLE",
    ]) {
      expect(env[key]).toBeDefined();
    }
  });

  it("keeps the image function outside the VPC", () => {
    const [image] = functionsWithEnv("BUCKET_NAME");
    expect(image).toBeDefined();
    expect(image?.Properties.VpcConfig).toBeUndefined();
  });

  it("wires revalidation through a FIFO queue and an on-demand tag table", () => {
    template.hasResourceProperties("AWS::SQS::Queue", { FifoQueue: true });
    template.hasResourceProperties("AWS::Lambda::EventSourceMapping", { BatchSize: 5 });
    template.hasResourceProperties("AWS::DynamoDB::GlobalTable", {
      BillingMode: "PAY_PER_REQUEST",
      KeySchema: [
        { AttributeName: "tag", KeyType: "HASH" },
        { AttributeName: "path", KeyType: "RANGE" },
      ],
      GlobalSecondaryIndexes: [Match.objectLike({ IndexName: "revalidate" })],
    });
  });

  it("serves through CloudFront with the default domain and asset behaviors", () => {
    template.hasResourceProperties("AWS::CloudFront::Distribution", {
      DistributionConfig: Match.objectLike({
        Aliases: Match.absent(),
        PriceClass: "PriceClass_All",
        CacheBehaviors: Match.arrayWith([
          Match.objectLike({ PathPattern: "_next/image*" }),
          Match.objectLike({ PathPattern: "_next/data/*" }),
          Match.objectLike({ PathPattern: "BUILD_ID" }),
          Match.objectLike({ PathPattern: "_next/*" }),
        ]),
      }),
    });
  });

  it("creates the uploads bucket with SSE-KMS, 7-day expiry and PUT CORS", () => {
    template.hasResourceProperties("AWS::S3::Bucket", {
      BucketName: { "Fn::Join": ["", ["evzla-uploads-", { Ref: "AWS::AccountId" }]] },
      BucketEncryption: {
        ServerSideEncryptionConfiguration: [
          Match.objectLike({ ServerSideEncryptionByDefault: { SSEAlgorithm: "aws:kms" } }),
        ],
      },
      LifecycleConfiguration: { Rules: [Match.objectLike({ ExpirationInDays: 7, Status: "Enabled" })] },
      CorsConfiguration: {
        CorsRules: [
          Match.objectLike({
            AllowedMethods: ["PUT"],
            AllowedOrigins: Match.arrayWith(["https://encuentramevzla.com"]),
          }),
        ],
      },
    });
  });

  it("creates the evzla-admin pool with Essentials, email OTP and no self sign-up", () => {
    template.hasResourceProperties("AWS::Cognito::UserPool", {
      UserPoolName: "evzla-admin",
      UserPoolTier: "ESSENTIALS",
      AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
      Policies: Match.objectLike({
        SignInPolicy: { AllowedFirstAuthFactors: Match.arrayWith(["EMAIL_OTP"]) },
      }),
    });
    template.hasResourceProperties("AWS::Cognito::UserPoolClient", {
      GenerateSecret: false,
      ExplicitAuthFlows: ["ALLOW_USER_AUTH", "ALLOW_REFRESH_TOKEN_AUTH"],
    });
  });

  it("issues 60-minute access/ID tokens and 30-day refresh tokens", () => {
    template.hasResourceProperties("AWS::Cognito::UserPoolClient", {
      AccessTokenValidity: 60,
      IdTokenValidity: 60,
      RefreshTokenValidity: 30 * 24 * 60,
      TokenValidityUnits: { AccessToken: "minutes", IdToken: "minutes", RefreshToken: "minutes" },
    });
  });

  it("grants the server only the three app secrets, uploads read/write/delete and the Cognito admin actions", () => {
    const serverRole = (serverFunction().Properties.Role as { "Fn::GetAtt": string[] })["Fn::GetAtt"][0];
    const policies = Object.values(resources).filter(
      (r) =>
        r.Type === "AWS::IAM::Policy" &&
        (r.Properties.Roles as { Ref: string }[]).some((role) => role.Ref === serverRole),
    );
    const statements = policies.flatMap(
      (p) => (p.Properties.PolicyDocument as { Statement: Record<string, unknown>[] }).Statement,
    );
    const text = JSON.stringify(statements);
    expect(text).toContain("secret:evzla/db/admin-??????");
    expect(text).toContain("secret:evzla/db/public-??????");
    expect(text).toContain("secret:evzla/app-??????");
    expect(text).not.toContain("evzla/db/job");
    expect(text).not.toContain("evzla/db/owner");
    expect(statements).toContainEqual(
      expect.objectContaining({
        Action: ["cognito-idp:AdminCreateUser", "cognito-idp:AdminDisableUser", "cognito-idp:AdminSetUserPassword"],
        Resource: { "Fn::GetAtt": [expect.stringMatching(/^AdminUserPool/), "Arn"] },
      }),
    );
    expect(statements).toContainEqual(
      expect.objectContaining({ Action: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"] }),
    );
    expect(text).not.toMatch(/"Resource":"\*"/);
  });

  it("schedules the purge job daily at 03:00 UTC in the VPC with only the job secret", () => {
    const [job] = functionsWithEnv("EVZLA_DB_SECRET_JOB");
    expect(job?.Properties).toMatchObject({
      Environment: { Variables: { EVZLA_DB_SECRET_JOB: "evzla/db/job" } },
      VpcConfig: { SecurityGroupIds: ["sg-0572bad681b9d656f"] },
    });
    template.hasResourceProperties("AWS::Scheduler::Schedule", {
      ScheduleExpression: "cron(0 3 * * ? *)",
      ScheduleExpressionTimezone: "Etc/UTC",
    });
  });

  it("retains every log group for one month", () => {
    const groups = Object.values(resources).filter((r) => r.Type === "AWS::Logs::LogGroup");
    expect(groups.length).toBeGreaterThan(0);
    for (const g of groups) expect(g.Properties.RetentionInDays).toBe(30);
  });

  // Un error no capturado puede volcar parámetros de queries: ningún log sale de CloudWatch.
  it("sends every Lambda to an explicit log group with no subscriptions or exports", () => {
    const fns = Object.values(resources).filter((r) => r.Type === "AWS::Lambda::Function");
    for (const fn of fns) {
      expect((fn.Properties.LoggingConfig as { LogGroup?: unknown } | undefined)?.LogGroup).toBeDefined();
    }
    const types = new Set(Object.values(resources).map((r) => r.Type));
    for (const forbidden of [
      "AWS::Logs::SubscriptionFilter",
      "AWS::Logs::Destination",
      "AWS::Logs::DeliveryDestination",
      "AWS::Logs::Delivery",
      "AWS::Logs::AccountPolicy",
      "AWS::KinesisFirehose::DeliveryStream",
    ]) {
      expect(types.has(forbidden)).toBe(false);
    }
  });

  it("sets a USD 5 monthly budget scoped to the project cost tag", () => {
    template.hasResourceProperties("AWS::Budgets::Budget", {
      Budget: Match.objectLike({
        BudgetLimit: { Amount: 5, Unit: "USD" },
        TimeUnit: "MONTHLY",
        CostFilters: { TagKeyValue: ["user:project$encuentramevzla"] },
      }),
      NotificationsWithSubscribers: Match.arrayWith([
        Match.objectLike({ Subscribers: [{ SubscriptionType: "EMAIL", Address: BUDGET_EMAIL }] }),
      ]),
    });
  });
});

describe("SES email", () => {
  it("creates the encuentramevzla.com identity with Easy DKIM in its own stack", () => {
    const { email } = synth();
    expect(email.region).toBe("sa-east-1");
    const t = Template.fromStack(email);
    t.hasResourceProperties("AWS::SES::EmailIdentity", {
      EmailIdentity: "encuentramevzla.com",
      DkimAttributes: { SigningEnabled: true },
      MailFromAttributes: Match.absent(),
    });
    for (const i of [1, 2, 3]) {
      t.hasOutput(`DkimRecord${i}Name`, {});
      t.hasOutput(`DkimRecord${i}Value`, {});
    }
  });

  it("sends Cognito mail through SES in sa-east-1 from no-reply@encuentramevzla.com", () => {
    template.hasResourceProperties("AWS::Cognito::UserPool", {
      EmailConfiguration: {
        EmailSendingAccount: "DEVELOPER",
        // RFC 2047: el nombre con tilde va codificado en el header From.
        From: `=?UTF-8?B?${Buffer.from("EncuéntrameVzla").toString("base64")}?= <no-reply@encuentramevzla.com>`,
        SourceArn: {
          "Fn::Join": ["", Match.arrayWith([":ses:sa-east-1:111111111111:identity/encuentramevzla.com"])],
        },
      },
    });
  });

  it("deploys after the email stack", () => {
    const { evzla, email } = synth();
    expect(evzla.dependencies).toContain(email);
  });
});

describe("origin verify header", () => {
  it("stores a generated secret as evzla/origin", () => {
    template.hasResourceProperties("AWS::SecretsManager::Secret", {
      Name: "evzla/origin",
      GenerateSecretString: Match.objectLike({ ExcludePunctuation: true }),
    });
  });

  it("sends x-origin-verify only to the server origin and exposes it as ORIGIN_VERIFY_SECRET", () => {
    const dist = Object.values(resources).find((r) => r.Type === "AWS::CloudFront::Distribution");
    const origins = (dist?.Properties.DistributionConfig as { Origins: Record<string, unknown>[] }).Origins;
    const withHeader = origins.filter((o) =>
      JSON.stringify(o.OriginCustomHeaders ?? []).includes("x-origin-verify"),
    );
    expect(withHeader).toHaveLength(1);
    expect(JSON.stringify(withHeader[0])).toContain("ServerFunction");
    expect(JSON.stringify(withHeader[0])).toContain("{{resolve:secretsmanager:");

    const env = (serverFunction().Properties.Environment as { Variables: Record<string, unknown> }).Variables;
    expect(JSON.stringify(env.ORIGIN_VERIFY_SECRET)).toMatch(/resolve:secretsmanager:/);
  });
});

describe("function URL access (ADR-0012)", () => {
  const EXPECTED = {
    server: { authType: "AWS_IAM", signing: "always" },
    image: { authType: "AWS_IAM", signing: "always" },
  } as const;
  const ALL_VIEWER_EXCEPT_HOST_HEADER = "b689b0a8-53d0-40ab-baf2-68738e2966ac";

  type Entry = [string, Resource];
  const entries = (type: string): Entry[] => Object.entries(resources).filter(([, r]) => r.Type === type);
  const refersTo = (value: unknown, logicalId: string): boolean => JSON.stringify(value).includes(`"${logicalId}"`);

  function functionId(envKey: string): string {
    const found = entries("AWS::Lambda::Function").find(([, r]) =>
      envKey in ((r.Properties.Environment as { Variables?: object } | undefined)?.Variables ?? {}),
    );
    if (!found) throw new Error(`function with ${envKey} not found`);
    return found[0];
  }

  function urlOf(fnId: string): Entry {
    const urls = entries("AWS::Lambda::Url").filter(([, r]) => refersTo(r.Properties.TargetFunctionArn, fnId));
    expect(urls).toHaveLength(1);
    return urls[0] as Entry;
  }

  function distributionId(): string {
    const [dist] = entries("AWS::CloudFront::Distribution");
    if (!dist) throw new Error("distribution not found");
    return dist[0];
  }

  function distributionConfig(): Record<string, unknown> {
    return resources[distributionId()]?.Properties.DistributionConfig as Record<string, unknown>;
  }

  function oacForUrl(urlId: string): Resource {
    const origins = distributionConfig().Origins as Record<string, unknown>[];
    const origin = origins.filter((o) => refersTo(o.DomainName, urlId));
    expect(origin).toHaveLength(1);
    const oacId = (origin[0]?.OriginAccessControlId as { "Fn::GetAtt"?: [string, string] } | undefined)?.["Fn::GetAtt"]?.[0];
    if (!oacId) throw new Error(`origin for ${urlId} has no OAC`);
    return resources[oacId] as Resource;
  }

  // El permiso que agrega el OAC apunta a la función vía GetAtt <Url>.FunctionArn, no a la función.
  function permissionsOn(fnId: string): Resource[] {
    const [urlId] = urlOf(fnId);
    return entries("AWS::Lambda::Permission")
      .filter(([, r]) => refersTo(r.Properties.FunctionName, fnId) || refersTo(r.Properties.FunctionName, urlId))
      .map(([, r]) => r);
  }

  const cases = [
    ["server", () => functionId("EVZLA_DB_SECRET_ADMIN")],
    ["image", () => functionId("BUCKET_NAME")],
  ] as const;

  it.each(cases)("gives the %s function exactly one URL with the expected AuthType (T1)", (name, fn) => {
    const [, url] = urlOf(fn());
    expect(url.Properties.AuthType).toBe(EXPECTED[name].authType);
  });

  it("fronts both URLs with their own sigv4 lambda OAC, leaving the S3 OAC apart (T2, AC-19)", () => {
    const all = entries("AWS::CloudFront::OriginAccessControl").map(([, r]) => r);
    expect(all).toHaveLength(3);
    const lambdaOacs = all.filter(
      (r) => (r.Properties.OriginAccessControlConfig as { OriginAccessControlOriginType: string }).OriginAccessControlOriginType === "lambda",
    );
    expect(lambdaOacs).toHaveLength(2);
    for (const [name, fn] of cases) {
      const [urlId] = urlOf(fn());
      expect(oacForUrl(urlId).Properties.OriginAccessControlConfig).toMatchObject({
        OriginAccessControlOriginType: "lambda",
        SigningProtocol: "sigv4",
        SigningBehavior: EXPECTED[name].signing,
      });
    }
  });

  it.each(cases)("lets only this distribution invoke the %s URL through CloudFront (T3, AC-20)", (_name, fn) => {
    const fromCloudFront = permissionsOn(fn()).filter((p) => p.Properties.Principal === "cloudfront.amazonaws.com");
    const viaUrl = fromCloudFront.filter((p) => p.Properties.Action === "lambda:InvokeFunctionUrl");
    const viaInvoke = fromCloudFront.filter((p) => p.Properties.Action === "lambda:InvokeFunction");
    expect(viaUrl).toHaveLength(1);
    expect(viaInvoke).toHaveLength(1);
    expect(viaUrl[0]?.Properties.FunctionUrlAuthType).toBeUndefined();
    expect(viaInvoke[0]?.Properties.InvokedViaFunctionUrl).toBe(true);
    for (const p of [...viaUrl, ...viaInvoke]) {
      expect(refersTo(p.Properties.SourceArn, distributionId())).toBe(true);
      expect(JSON.stringify(p.Properties.SourceArn)).not.toContain("*");
    }
  });

  it.each(cases)("grants no public (*) permission on the %s function (T4, AC-22)", (_name, fn) => {
    const publicPermissions = permissionsOn(fn()).filter((p) => p.Properties.Principal === "*");
    expect(publicPermissions).toHaveLength(0);
  });

  it("grants no public (*) Lambda permission anywhere in the template (T4b, AC-22)", () => {
    const publicPermissions = entries("AWS::Lambda::Permission").filter(([, p]) => p.Properties.Principal === "*");
    expect(publicPermissions.map(([id]) => id)).toEqual([]);
  });

  it("keeps the revalidation token and the body hash out of the cache key and disables access logs (T5)", () => {
    const [, policy] = entries("AWS::CloudFront::CachePolicy").find(([id]) => id.includes("ServerCachePolicy")) ?? [];
    const headers = JSON.stringify(policy?.Properties.CachePolicyConfig);
    expect(headers).toContain("next-router-state-tree");
    expect(headers).not.toContain("x-revalidate-token");
    expect(headers).not.toContain("x-amz-content-sha256");
    expect(distributionConfig().Logging).toBeUndefined();
  });

  it("forwards every viewer header except Host to the server and image origins (T6, AC-24)", () => {
    const config = distributionConfig();
    const image = (config.CacheBehaviors as Record<string, unknown>[]).find((b) => b.PathPattern === "_next/image*");
    for (const behavior of [config.DefaultCacheBehavior as Record<string, unknown>, image]) {
      expect(behavior?.OriginRequestPolicyId).toBe(ALL_VIEWER_EXCEPT_HOST_HEADER);
    }
  });
});

describe("viewer request function (0042, 0043)", () => {
  type EdgeRequest = { uri: string; headers: Record<string, { value: string }> };

  function viewerRequest(uri: string, headers: EdgeRequest["headers"] = {}): EdgeRequest & { statusCode?: number } {
    const functions = Object.values(resources).filter((r) => r.Type === "AWS::CloudFront::Function");
    expect(functions).toHaveLength(1);
    const code = functions[0]?.Properties.FunctionCode as string;
    const event = {
      viewer: { ip: "192.0.2.7" },
      request: { uri, headers: { host: { value: "example.com" }, ...headers } },
    };
    return runInNewContext(`${code};handler(event)`, { event }) as EdgeRequest & { statusCode?: number };
  }

  it.each([
    "/index.php",
    "/xmlrpc.PHP",
    "/old/shell.php7",
    "/index.php/extra",
    "/wp-login.php",
    "/wp-admin/",
    "/blog/wp-includes/wlwmanifest.xml",
    "//wp-json/users",
    "/.env",
    "/.env.production",
    "/api/.env",
    "/.git/config",
    "/.aws/credentials",
    "/cgi-bin/luci",
  ])("answers 404 to %s without reaching the function (S1)", (uri) => {
    expect(viewerRequest(uri).statusCode).toBe(404);
  });

  it.each([
    "/",
    "/buscar",
    "/servicios/editar/wp-Ab3_x9",
    "/servicios/terminos",
    "/admin/login",
    "/api/revalidate",
    "/robots.txt",
    "/.well-known/security.txt",
    "/__smoke-no-existe",
  ])("lets %s through with x-forwarded-host (S2)", (uri) => {
    const result = viewerRequest(uri);
    expect(result.statusCode).toBeUndefined();
    expect(result.uri).toBe(uri);
    expect(result.headers["x-forwarded-host"]).toEqual({ value: "example.com" });
  });

  it("writes the connection IP over any x-viewer-ip sent by the visitor (0043, S1)", () => {
    expect(viewerRequest("/").headers["x-viewer-ip"]).toEqual({ value: "192.0.2.7" });
    const spoofed = viewerRequest("/", { "x-viewer-ip": { value: "203.0.113.9" } });
    expect(spoofed.headers["x-viewer-ip"]).toEqual({ value: "192.0.2.7" });
  });
});

describe("server cache policy (0030)", () => {
  function serverCachePolicyConfig(): Record<string, unknown> {
    const policy = Object.entries(resources).find(
      ([id, r]) => r.Type === "AWS::CloudFront::CachePolicy" && id.includes("ServerCachePolicy"),
    );
    if (!policy) throw new Error("server cache policy not found");
    return policy[1].Properties.CachePolicyConfig as Record<string, unknown>;
  }

  it("caps the shared cache of server responses at 300 s without caching by default (AC-5)", () => {
    expect(serverCachePolicyConfig()).toMatchObject({ MinTTL: 0, DefaultTTL: 0, MaxTTL: 300 });
  });

  it("keeps the cache key identical: every cookie and query string plus the RSC headers (AC-5, S-3)", () => {
    expect(serverCachePolicyConfig().ParametersInCacheKeyAndForwardedToOrigin).toEqual({
      CookiesConfig: { CookieBehavior: "all" },
      EnableAcceptEncodingBrotli: true,
      EnableAcceptEncodingGzip: true,
      HeadersConfig: {
        HeaderBehavior: "whitelist",
        Headers: ["accept", "rsc", "next-router-prefetch", "next-router-state-tree", "next-url", "x-prerender-revalidate"],
      },
      QueryStringsConfig: { QueryStringBehavior: "all" },
    });
  });
});

describe("HTML invalidation on deploy (0030, ADR-0013)", () => {
  type Statement = { Action: string | string[]; Resource: unknown; Effect: string };
  type Entry = [string, Resource & { DependsOn?: string[] }];
  const FIXTURE_BUILD_ID = "fixture-build";

  const entries = (type: string): Entry[] =>
    Object.entries(resources).filter(([, r]) => r.Type === type) as Entry[];
  const idOf = (type: string, fragment: string): string => {
    const found = entries(type).filter(([id]) => id.includes(fragment));
    expect(found).toHaveLength(1);
    return (found[0] as Entry)[0];
  };
  const actionsOf = (statement: Statement): string[] =>
    Array.isArray(statement.Action) ? statement.Action : [statement.Action];
  const statementsOf = (policies: Resource[]): Statement[] =>
    policies.flatMap((p) => (p.Properties.PolicyDocument as { Statement: Statement[] }).Statement);

  function invalidation(from: Record<string, Resource> = resources): Entry {
    const found = Object.entries(from).filter(([, r]) => r.Type === "Custom::AWS") as Entry[];
    expect(found).toHaveLength(1);
    return found[0] as Entry;
  }

  function distributionLogicalId(): string {
    const [dist] = entries("AWS::CloudFront::Distribution");
    if (!dist) throw new Error("distribution not found");
    return dist[0];
  }

  function serverFunctionId(): string {
    const found = entries("AWS::Lambda::Function").find(([, r]) =>
      "EVZLA_DB_SECRET_ADMIN" in ((r.Properties.Environment as { Variables?: object } | undefined)?.Variables ?? {}),
    );
    if (!found) throw new Error("server function not found");
    return found[0];
  }

  function invalidationPolicy(): Statement[] {
    const [, cr] = invalidation();
    const handlerId = JSON.stringify(cr.Properties.ServiceToken).match(/"(AWS[0-9A-Za-z]+)"/)?.[1];
    if (!handlerId) throw new Error("invalidation handler not found");
    const roleId = (resources[handlerId]?.Properties.Role as { "Fn::GetAtt": string[] })["Fn::GetAtt"][0];
    return statementsOf(
      entries("AWS::IAM::Policy")
        .filter(([, p]) => (p.Properties.Roles as { Ref: string }[]).some((role) => role.Ref === roleId))
        .map(([, p]) => p),
    );
  }

  it("invalidates /* of this stack's distribution exactly once (AC-1)", () => {
    const [, cr] = invalidation();
    for (const call of [cr.Properties.Create, cr.Properties.Update]) {
      const text = JSON.stringify(call);
      expect(text).toContain('\\"service\\":\\"CloudFront\\"');
      expect(text).toContain('\\"action\\":\\"createInvalidation\\"');
      expect(text).toContain('\\"Items\\":[\\"/*\\"]');
      expect(text).toContain(`{"Ref":"${distributionLogicalId()}"}`);
    }
    expect(cr.Properties.Delete).toBeUndefined();
  });

  it("never invalidates through a BucketDeployment (AC-1, AC-4)", () => {
    for (const [, deployment] of entries("Custom::CDKBucketDeployment")) {
      expect(deployment.Properties.DistributionId).toBeUndefined();
      expect(deployment.Properties.DistributionPaths).toBeUndefined();
    }
  });

  it("runs after the server code, the assets, the cache seed and the tag cache are deployed (AC-2)", () => {
    const [, cr] = invalidation();
    expect(cr.DependsOn).toEqual(
      expect.arrayContaining([
        serverFunctionId(),
        idOf("Custom::CDKBucketDeployment", "VersionedAssets"),
        idOf("Custom::CDKBucketDeployment", "UnversionedAssets"),
        idOf("Custom::CDKBucketDeployment", "CacheSeed"),
        idOf("AWS::CloudFormation::CustomResource", "TagCacheInit"),
      ]),
    );
  });

  it("keys the call on the build id so every new build re-invalidates (AC-3)", () => {
    const [, cr] = invalidation();
    for (const call of [cr.Properties.Create, cr.Properties.Update]) {
      expect(JSON.stringify(call)).toContain(`\\"CallerReference\\":\\"evzla-${FIXTURE_BUILD_ID}\\"`);
    }

    const workDir = mkdtempSync(path.join(tmpdir(), "evzla-build-id-"));
    try {
      cpSync(path.join(infraDir, "test/fixtures/web"), path.join(workDir, "web"), { recursive: true });
      writeFileSync(path.join(workDir, "web/.open-next/assets/BUILD_ID"), "next-build-2\n");
      const { evzla } = synth({ openNextPath: path.join(workDir, "web/.open-next") });
      const other = Template.fromStack(evzla).toJSON().Resources as Record<string, Resource>;
      const [, otherCr] = invalidation(other);
      expect(JSON.stringify(otherCr.Properties.Create)).toContain('\\"CallerReference\\":\\"evzla-next-build-2\\"');
      expect(otherCr.Properties.Update).not.toEqual(cr.Properties.Update);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it("grants the invalidation handler only CreateInvalidation on this distribution, with the bundled SDK (AC-4)", () => {
    const [, cr] = invalidation();
    expect(cr.Properties.InstallLatestAwsSdk).toBe(false);
    expect(invalidationPolicy()).toEqual([
      {
        Effect: "Allow",
        Action: "cloudfront:CreateInvalidation",
        Resource: {
          "Fn::Join": [
            "",
            ["arn:", { Ref: "AWS::Partition" }, ":cloudfront::111111111111:distribution/", { Ref: distributionLogicalId() }],
          ],
        },
      },
    ]);
  });

  it("never grants a CloudFront action on every resource anywhere in the stack (AC-4)", () => {
    const cloudFrontOnAnything = statementsOf(entries("AWS::IAM::Policy").map(([, p]) => p)).filter(
      (s) => actionsOf(s).some((a) => a.startsWith("cloudfront:")) && JSON.stringify(s.Resource) === '"*"',
    );
    expect(cloudFrontOnAnything).toEqual([]);
  });

  it("keeps CloudFront out of the public server function: no permission, no distribution id (S-2)", () => {
    const fn = resources[serverFunctionId()] as Resource;
    const env = (fn.Properties.Environment as { Variables: Record<string, unknown> }).Variables;
    expect(env.CLOUDFRONT_DISTRIBUTION_ID).toBeUndefined();
    const roleId = (fn.Properties.Role as { "Fn::GetAtt": string[] })["Fn::GetAtt"][0];
    const serverPolicies = entries("AWS::IAM::Policy")
      .filter(([, p]) => (p.Properties.Roles as { Ref: string }[]).some((role) => role.Ref === roleId))
      .map(([, p]) => p);
    expect(JSON.stringify(serverPolicies)).not.toContain("cloudfront:");
  });

  it("logs the invalidation handler to its own retained log group", () => {
    const [, cr] = invalidation();
    const handlerId = JSON.stringify(cr.Properties.ServiceToken).match(/"(AWS[0-9A-Za-z]+)"/)?.[1] ?? "";
    const logGroup = (resources[handlerId]?.Properties.LoggingConfig as { LogGroup?: { Ref?: string } } | undefined)
      ?.LogGroup?.Ref;
    expect(logGroup).toContain("HtmlInvalidationLogs");
    expect(resources[logGroup ?? ""]?.Properties.RetentionInDays).toBe(30);
  });
});

describe("server bundle symlinks", () => {
  let workDir: string;

  beforeAll(() => {
    // Reproduce el layout pnpm de OpenNext: next es un symlink a node_modules/.pnpm y solo encuentra
    // @swc/helpers como hermano dentro de .pnpm; postgres queda como symlink en .next/node_modules.
    workDir = mkdtempSync(path.join(tmpdir(), "evzla-open-next-"));
    const web = path.join(workDir, "web");
    cpSync(path.join(infraDir, "test/fixtures/web"), web, { recursive: true });
    const bundle = path.join(web, ".open-next/server-functions/default");
    const store = path.join(bundle, "node_modules/.pnpm/next@1.0.0/node_modules");
    mkdirSync(path.join(store, "next"), { recursive: true });
    writeFileSync(path.join(store, "next/index.js"), 'module.exports = require("@swc/helpers");');
    mkdirSync(path.join(store, "@swc/helpers"), { recursive: true });
    writeFileSync(path.join(store, "@swc/helpers/index.js"), 'module.exports = "swc-ok";');
    const appModules = path.join(bundle, "apps/web/node_modules");
    mkdirSync(appModules, { recursive: true });
    symlinkSync(path.relative(appModules, path.join(store, "next")), path.join(appModules, "next"), "dir");

    const pnpmPostgres = path.join(bundle, "node_modules/.pnpm/postgres@3.4.9/node_modules/postgres");
    mkdirSync(pnpmPostgres, { recursive: true });
    writeFileSync(path.join(pnpmPostgres, "package.json"), JSON.stringify({ name: "postgres", main: "index.js" }));
    writeFileSync(path.join(pnpmPostgres, "index.js"), 'module.exports = "postgres-ok";');
    const nextModules = path.join(bundle, "apps/web/.next/node_modules");
    mkdirSync(nextModules, { recursive: true });
    symlinkSync(path.relative(nextModules, pnpmPostgres), path.join(nextModules, "postgres-635d2c4bff0272e6"), "dir");
  });

  afterAll(() => rmSync(workDir, { recursive: true, force: true }));

  it("ships the server as a zip that keeps pnpm symlinks resolvable", () => {
    const { evzla } = synth({ openNextPath: path.join(workDir, "web/.open-next") });
    const json = Template.fromStack(evzla).toJSON() as { Resources: Record<string, Resource> };
    const server = Object.values(json.Resources).find(
      (r) =>
        r.Type === "AWS::Lambda::Function" &&
        "EVZLA_DB_SECRET_ADMIN" in ((r.Properties.Environment as { Variables: object }).Variables ?? {}),
    );
    const s3Key = (server?.Properties.Code as { S3Key?: string } | undefined)?.S3Key;
    if (!s3Key) throw new Error("server asset key missing");
    const zip = path.join((evzla.node.root as App).outdir, `asset.${s3Key}`);
    expect(existsSync(zip)).toBe(true);

    const extracted = path.join(workDir, "extracted");
    execFileSync("unzip", ["-q", zip, "-d", extracted]);
    const nextLink = path.join(extracted, "apps/web/node_modules/next");
    expect(lstatSync(nextLink).isSymbolicLink()).toBe(true);

    const load = (rel: string) =>
      execFileSync(process.execPath, ["-e", `process.stdout.write(require(${JSON.stringify(rel)}))`], {
        cwd: extracted,
        encoding: "utf8",
      });
    expect(load("./apps/web/node_modules/next")).toBe("swc-ok");
    expect(load("./apps/web/.next/node_modules/postgres-635d2c4bff0272e6")).toBe("postgres-ok");
  });
});

describe("customDomain flag", () => {
  it("adds a us-east-1 certificate stack and aliases only when enabled", () => {
    const { evzla, certificate } = synth({ customDomain: "true" });
    if (!certificate) throw new Error("certificate stack missing");
    expect(certificate.region).toBe("us-east-1");
    Template.fromStack(certificate).hasResourceProperties("AWS::CertificateManager::Certificate", {
      DomainName: "encuentramevzla.com",
      ValidationMethod: "DNS",
    });
    Template.fromStack(evzla).hasResourceProperties("AWS::CloudFront::Distribution", {
      DistributionConfig: Match.objectLike({ Aliases: ["encuentramevzla.com", "www.encuentramevzla.com"] }),
    });
  });

  it("does not create the certificate stack by default", () => {
    expect(synth().certificate).toBeUndefined();
  });
});
