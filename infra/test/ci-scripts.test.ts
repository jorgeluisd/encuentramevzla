import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { isolatedGitEnv } from "./support/git-env.js";

const scriptsDir = fileURLToPath(new URL("../scripts/ci/", import.meta.url));

type ScriptRun = { status: number | null; stdout: string; stderr: string; output: string };

function runScript(script: string, cwd: string, env: Record<string, string>, args: string[] = []): ScriptRun {
  const outputDir = mkdtempSync(path.join(tmpdir(), "evzla-ci-out-"));
  try {
    const outputFile = path.join(outputDir, "github-output");
    writeFileSync(outputFile, "");
    const result = spawnSync(process.execPath, [path.join(scriptsDir, script), ...args], {
      cwd,
      encoding: "utf8",
      env: { ...isolatedGitEnv, GITHUB_OUTPUT: outputFile, ...env },
      timeout: 30_000,
    });
    const output = readFileSync(outputFile, "utf8");
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, output };
  } finally {
    rmSync(outputDir, { recursive: true, force: true });
  }
}

describe("scripts/ci imports", () => {
  const scripts = readdirSync(scriptsDir).filter((file) => file.endsWith(".mjs"));

  const IMPORT_FORMS =
    /^(?:import|export)\b[^;"']*?\bfrom\s+["']([^"']+)["']|^import\s+["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)/gm;
  const importSpecifiers = (source: string): (string | undefined)[] =>
    [...source.matchAll(IMPORT_FORMS)].map((match) => match[1] ?? match[2] ?? match[3]);

  it("finds every import form: from, side-effect, re-export and dynamic", () => {
    const source = [
      'import { a } from "node:fs";',
      'import "side-effect";',
      'export { b } from "re-export";',
      'export * from "star";',
      'const c = await import("dynamic");',
    ].join("\n");
    expect(importSpecifiers(source)).toEqual(["node:fs", "side-effect", "re-export", "star", "dynamic"]);
  });

  // El job `resolve` corre sin `pnpm install`: solo node:* y el helper local compartido.
  it.each(scripts)("%s imports only node:* modules or ./cli.mjs", (script) => {
    const source = readFileSync(path.join(scriptsDir, script), "utf8");
    const specifiers = importSpecifiers(source);
    expect(specifiers.length).toBeGreaterThan(0);
    for (const specifier of specifiers) expect(specifier).toMatch(/^node:|^\.\/cli\.mjs$/);
  });
});

describe("resolve-ref.mjs", () => {
  let repo: string;
  let mainHead: string;
  let mainFirst: string;
  let sideCommit: string;

  const git = (...args: string[]): string =>
    execFileSync("git", ["-c", "user.name=ci-test", "-c", "user.email=ci-test@example.com", ...args], {
      cwd: repo,
      encoding: "utf8",
      env: isolatedGitEnv,
    }).trim();

  const commit = (message: string): string => {
    git("commit", "--allow-empty", "--no-gpg-sign", "-m", message);
    return git("rev-parse", "HEAD");
  };

  const resolve = (env: Record<string, string>): ScriptRun =>
    runScript("resolve-ref.mjs", repo, { GITHUB_SHA: mainHead, ...env });

  beforeAll(() => {
    repo = mkdtempSync(path.join(tmpdir(), "evzla-resolve-ref-"));
    git("init", "--quiet", "--initial-branch=main");
    mainFirst = commit("first");
    git("tag", "-a", "--no-sign", "v1.0.0", "-m", "release", mainFirst);
    mainHead = commit("second");
    git("update-ref", "refs/remotes/origin/main", mainHead);
    git("switch", "--quiet", "-c", "side", mainFirst);
    sideCommit = commit("side");
    git("tag", "side-tag", sideCommit);
    git("switch", "--quiet", "main");
  });

  afterAll(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it("uses GITHUB_SHA when the event is not workflow_dispatch, ignoring INPUT_REF", () => {
    const run = resolve({ EVENT_NAME: "push", INPUT_REF: mainFirst });
    expect(run.status).toBe(0);
    expect(run.output).toBe(`sha=${mainHead}\n`);
  });

  it("uses GITHUB_SHA on workflow_dispatch with an empty ref", () => {
    const run = resolve({ EVENT_NAME: "workflow_dispatch", INPUT_REF: "  ", GITHUB_SHA: mainFirst });
    expect(run.status).toBe(0);
    expect(run.output).toBe(`sha=${mainFirst}\n`);
  });

  it("accepts a 40-hex SHA that is an ancestor of origin/main", () => {
    const run = resolve({ EVENT_NAME: "workflow_dispatch", INPUT_REF: mainFirst });
    expect(run.status).toBe(0);
    expect(run.output).toBe(`sha=${mainFirst}\n`);
  });

  it("rejects a SHA that is not an ancestor of origin/main", () => {
    const run = resolve({ EVENT_NAME: "workflow_dispatch", INPUT_REF: sideCommit });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("no es ancestro de origin/main");
    expect(run.output).toBe("");
  });

  it("resolves an existing annotated tag to its commit SHA", () => {
    const run = resolve({ EVENT_NAME: "workflow_dispatch", INPUT_REF: "v1.0.0" });
    expect(run.status).toBe(0);
    expect(run.output).toBe(`sha=${mainFirst}\n`);
  });

  it("rejects an existing tag whose commit is not an ancestor of origin/main", () => {
    const run = resolve({ EVENT_NAME: "workflow_dispatch", INPUT_REF: "side-tag" });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("no es ancestro de origin/main");
    expect(run.output).toBe("");
  });

  it("rejects a tag that does not exist", () => {
    const run = resolve({ EVENT_NAME: "workflow_dispatch", INPUT_REF: "v9.9.9" });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("no existe");
    expect(run.output).toBe("");
  });

  it("rejects a well-formed 40-hex SHA that is not in the repository", () => {
    const run = resolve({ EVENT_NAME: "workflow_dispatch", INPUT_REF: "0".repeat(40) });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("no existe");
    expect(run.output).toBe("");
  });

  it.each([
    ["an uppercase", (sha: string) => sha.toUpperCase()],
    ["a mixed-case", (sha: string) => sha.replace(/[a-f]/, (letter) => letter.toUpperCase())],
  ])("rejects %s 40-hex SHA with a message about the case, not a missing tag", (_label, recase) => {
    const run = resolve({ EVENT_NAME: "workflow_dispatch", INPUT_REF: recase(mainFirst) });
    expect(run.status).toBe(1);
    expect(run.stderr).toBe("resolve-ref: el SHA debe ir en minúsculas\n");
    expect(run.output).toBe("");
  });

  it.each([
    ["garbage with shell metacharacters", "main; touch pwned"],
    ["a value starting with '-' that git would read as an option", "--upload-pack=touch pwned"],
    ["a workflow command injection attempt", "::set-output name=sha::evil"],
  ])("rejects %s without echoing the value", (_label, ref) => {
    const run = resolve({ EVENT_NAME: "workflow_dispatch", INPUT_REF: ref });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("ref inválido");
    expect(run.stderr + run.stdout).not.toContain(ref);
    expect(run.output).toBe("");
  });

  it("fails closed when GITHUB_SHA is not a 40-hex SHA", () => {
    const run = resolve({ EVENT_NAME: "push", GITHUB_SHA: "not-a-sha" });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("GITHUB_SHA inválido");
    expect(run.output).toBe("");
  });
});

describe("check-main-tip.mjs", () => {
  const STALE_MESSAGE = "el SHA aprobado ya no es la punta de origin/main";
  let root: string;
  let clone: string;
  let approvedSha: string;
  let newerSha: string;

  const gitIn = (cwd: string, ...args: string[]): string =>
    execFileSync("git", ["-c", "user.name=ci-test", "-c", "user.email=ci-test@example.com", ...args], {
      cwd,
      encoding: "utf8",
      env: isolatedGitEnv,
    }).trim();

  let shallowClone: string;

  const checkTip = (env: Record<string, string>): ScriptRun => runScript("check-main-tip.mjs", clone, env);

  beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), "evzla-main-tip-"));
    const origin = path.join(root, "origin.git");
    const author = path.join(root, "author");
    clone = path.join(root, "clone");
    gitIn(root, "init", "--quiet", "--bare", "--initial-branch=main", origin);
    gitIn(root, "init", "--quiet", "--initial-branch=main", author);
    gitIn(author, "commit", "--allow-empty", "--no-gpg-sign", "-m", "approved");
    approvedSha = gitIn(author, "rev-parse", "HEAD");
    gitIn(author, "push", "--quiet", origin, "main");
    gitIn(root, "clone", "--quiet", `file://${origin}`, clone);
    shallowClone = path.join(root, "shallow");
    gitIn(root, "clone", "--quiet", "--depth=1", `file://${origin}`, shallowClone);
    gitIn(author, "commit", "--allow-empty", "--no-gpg-sign", "-m", "newer");
    newerSha = gitIn(author, "rev-parse", "HEAD");
    gitIn(author, "push", "--quiet", origin, "main");
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("passes when the approved sha is the tip of origin/main fetched right now", () => {
    const run = checkTip({ EXPECTED_SHA: newerSha });
    expect(run.status).toBe(0);
  });

  it("fails with a fixed message, echoing no sha, when main moved past the approved sha", () => {
    const run = checkTip({ EXPECTED_SHA: approvedSha });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(STALE_MESSAGE);
    expect(run.stderr + run.stdout).not.toContain(approvedSha);
    expect(run.stderr + run.stdout).not.toContain(newerSha);
  });

  it.each([
    ["passes", () => newerSha, 0],
    ["fails", () => approvedSha, 1],
  ])("on a shallow checkout like the CI one, %s against the freshly fetched tip", (_label, sha, status) => {
    const run = runScript("check-main-tip.mjs", shallowClone, { EXPECTED_SHA: sha() });
    expect(run.status).toBe(status);
  });

  it.each([
    ["missing", {}],
    ["not a 40-hex sha", { EXPECTED_SHA: "main; touch pwned" }],
  ])("fails closed when EXPECTED_SHA is %s, without echoing it", (_label, env: Record<string, string>) => {
    const run = checkTip(env);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("EXPECTED_SHA inválido");
    expect(run.stderr + run.stdout).not.toContain("pwned");
  });

  it("fails closed when origin cannot be fetched", () => {
    const offline = mkdtempSync(path.join(tmpdir(), "evzla-main-tip-offline-"));
    let run: ScriptRun;
    try {
      gitIn(offline, "init", "--quiet", "--initial-branch=main");
      gitIn(offline, "remote", "add", "origin", `file://${path.join(offline, "missing.git")}`);
      run = runScript("check-main-tip.mjs", offline, { EXPECTED_SHA: newerSha });
    } finally {
      rmSync(offline, { recursive: true, force: true });
    }
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("no se pudo leer la punta de origin/main");
  });
});

describe("check-public-env.mjs", () => {
  let dir: string;

  const check = (contents: string): ScriptRun => {
    const envFile = path.join(dir, ".env.production");
    writeFileSync(envFile, contents);
    return runScript("check-public-env.mjs", dir, {}, [envFile]);
  };

  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "evzla-public-env-"));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("passes with only NEXT_PUBLIC_ keys, comments and blank lines", () => {
    const run = check("# comentario\n\nNEXT_PUBLIC_SITE_KEY=synthetic-site-key\n  \nexport NEXT_PUBLIC_FLAG=1\n");
    expect(run.status).toBe(0);
  });

  it("fails on a key without the NEXT_PUBLIC_ prefix, printing only line number and key", () => {
    const run = check("NEXT_PUBLIC_SITE_KEY=synthetic-site-key\nDATABASE_URL=postgres://synthetic-secret-value\n");
    expect(run.status).toBe(1);
    expect(run.stderr).toBe("check-public-env: línea 2: clave DATABASE_URL sin prefijo NEXT_PUBLIC_\n");
    expect(run.stderr + run.stdout).not.toContain("synthetic-secret-value");
    expect(run.stderr + run.stdout).not.toContain("synthetic-site-key");
  });

  it("fails on an exported key without the prefix and reports every offending line", () => {
    const run = check("export FOO=synthetic-secret-value\nNEXT_PUBLIC_OK=1\nBAR=synthetic-secret-value\n");
    expect(run.status).toBe(1);
    expect(run.stderr).toBe(
      "check-public-env: línea 1: clave FOO sin prefijo NEXT_PUBLIC_\n" +
        "check-public-env: línea 3: clave BAR sin prefijo NEXT_PUBLIC_\n",
    );
    expect(run.stderr + run.stdout).not.toContain("synthetic-secret-value");
  });

  it("fails on a line that is not a KEY=value assignment without echoing its content", () => {
    const run = check("NEXT_PUBLIC_OK=1\nsynthetic-pasted-secret\n");
    expect(run.status).toBe(1);
    expect(run.stderr).toBe("check-public-env: línea 2: no es una asignación CLAVE=valor\n");
    expect(run.stderr + run.stdout).not.toContain("synthetic-pasted-secret");
  });

  it("fails closed when the file path is missing or unreadable", () => {
    const missingArg = runScript("check-public-env.mjs", dir, {});
    expect(missingArg.status).toBe(1);
    expect(missingArg.stderr).toBe("check-public-env: falta la ruta del archivo\n");

    const unreadable = runScript("check-public-env.mjs", dir, {}, [path.join(dir, "does-not-exist")]);
    expect(unreadable.status).toBe(1);
    expect(unreadable.stderr).toBe("check-public-env: no se pudo leer el archivo\n");
  });
});

describe("check-bundle.mjs", () => {
  let workDir: string;
  let bundle: string;

  // Los patrones de secreto se arman en runtime para que el repo no contenga literales que los imiten.
  const syntheticAccessKeyId = ["AK", "IA"].join("") + "TESTONLY" + "0".repeat(8);
  const syntheticPemHeader = ["-----BEGIN", "RSA", "PRIVATE", "KEY-----"].join(" ");

  const write = (relativePath: string, contents: string): void => {
    const file = path.join(bundle, relativePath);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, contents);
  };

  const link = (relativePath: string, target: string): void => {
    const file = path.join(bundle, relativePath);
    mkdirSync(path.dirname(file), { recursive: true });
    symlinkSync(target, file);
  };

  const check = (args: string[] = [bundle]): ScriptRun => runScript("check-bundle.mjs", workDir, {}, args);

  beforeEach(() => {
    workDir = mkdtempSync(path.join(tmpdir(), "evzla-check-bundle-"));
    bundle = path.join(workDir, ".open-next");
    mkdirSync(bundle);
    write("open-next.output.json", '{"edgeFunctions":{}}');
    write("server-functions/default/index.mjs", 'export const siteKey = "NEXT_PUBLIC_SITE_KEY:synthetic-public";\n');
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it("passes on a clean bundle with open-next.output.json", () => {
    const run = check();
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
  });

  it("fails when open-next.output.json is missing (AC-23)", () => {
    rmSync(path.join(bundle, "open-next.output.json"));
    const run = check();
    expect(run.status).toBe(1);
    expect(run.stderr).toBe("check-bundle: falta open-next.output.json\n");
  });

  it.each([".env", ".env.local", "x.pem", "x.key"])("fails on a forbidden file name %s listing only its path", (name) => {
    write(`server-functions/default/${name}`, "synthetic-secret-value");
    const run = check();
    expect(run.status).toBe(1);
    expect(run.stderr).toBe(`check-bundle: "server-functions/default/${name}": nombre de archivo prohibido\n`);
    expect(run.stderr + run.stdout).not.toContain("synthetic-secret-value");
  });

  // Next.js copia el .env.production versionado dentro de la función del servidor.
  it("passes on a .env.production with only NEXT_PUBLIC_ keys", () => {
    write("server-functions/default/apps/web/.env.production", "# público\nNEXT_PUBLIC_SITE_KEY=synthetic-public\n");
    const run = check();
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
  });

  it.each([
    ["a non-public key", "NEXT_PUBLIC_SITE_KEY=ok\nDB_PASSWORD=synthetic-secret-value\n"],
    ["a line that is not an assignment", "synthetic-secret-value\n"],
  ])("fails on a .env.production with %s, listing only its path", (_label, contents) => {
    write("server-functions/default/apps/web/.env.production", contents);
    const run = check();
    expect(run.status).toBe(1);
    expect(run.stderr).toBe(
      'check-bundle: "server-functions/default/apps/web/.env.production": .env con claves que no son NEXT_PUBLIC_\n',
    );
    expect(run.stderr + run.stdout).not.toContain("synthetic-secret-value");
  });

  it.each([".env.production.local", ".ENV.PRODUCTION"])("still forbids %s", (name) => {
    write(`server-functions/default/${name}`, "NEXT_PUBLIC_SITE_KEY=ok\n");
    const run = check();
    expect(run.status).toBe(1);
    expect(run.stderr).toBe(`check-bundle: "server-functions/default/${name}": nombre de archivo prohibido\n`);
  });

  it("still forbids a .env.production symlink", () => {
    link("server-functions/default/.env.production", "index.mjs");
    const run = check();
    expect(run.status).toBe(1);
    expect(run.stderr).toBe('check-bundle: "server-functions/default/.env.production": nombre de archivo prohibido\n');
  });

  it.each([
    ["an AWS access key id", () => `const k = "${syntheticAccessKeyId}";`],
    ["a private key PEM header", () => `${syntheticPemHeader}\nsynthetic-body\n`],
  ])("fails on content with %s, listing only the path", (_label, contents) => {
    const secret = contents();
    write("assets/chunk.js", secret);
    const run = check();
    expect(run.status).toBe(1);
    expect(run.stderr).toBe('check-bundle: "assets/chunk.js": contenido con patrón de secreto\n');
    expect(run.stderr + run.stdout).not.toContain(secret.split("\n")[0] ?? secret);
  });

  it("fails on a symlink pointing outside the bundle by absolute path or by ../..", () => {
    writeFileSync(path.join(workDir, "outside.txt"), "x");
    link("server-functions/default/host", path.join(workDir, "outside.txt"));
    link("server-functions/up", "../..");
    const run = check();
    expect(run.status).toBe(1);
    expect(run.stderr).toBe(
      'check-bundle: "server-functions/default/host": symlink fuera del bundle\n' +
        'check-bundle: "server-functions/up": symlink fuera del bundle\n',
    );
  });

  it("does not flag the SDK property access to the secret key field, only an assigned value", () => {
    const field = ["aws", "secret", "access", "key"].join("_");
    write("server-functions/default/sdk.js", `secretAccessKey: profile.${field}, ok: typeof e.${field}=="string"`);
    expect(check().status).toBe(0);

    const assigned = `${field} = ${"Q".repeat(40)}`;
    write("assets/config.ini", `[default]\n${assigned}\n`);
    const run = check();
    expect(run.status).toBe(1);
    expect(run.stderr).toBe('check-bundle: "assets/config.ini": contenido con patrón de secreto\n');
    expect(run.stderr + run.stdout).not.toContain("Q".repeat(40));
  });

  // next/dist/compiled/fast-jwt (16.4.5+) es una sola línea: el inicio de un PEM con etiqueta variable y un
  // texto de clave privada muy posterior no forman un encabezado PEM.
  it("does not flag a minified PEM encoder whose label is a variable, only real PEM headers", () => {
    const begin = ["-----", "BEGIN "].join("");
    const tail = ["PRIVATE", "KEY-----"].join(" ");
    write(
      "server-functions/default/fast-jwt.js",
      `const o=["${begin}"+t.label+"-----"];o.push("-----END "+t.label+"-----");const x="${tail}";`,
    );
    expect(check().status).toBe(0);

    for (const label of ["", "EC ", "OPENSSH ", "ENCRYPTED "]) {
      write("assets/key.txt", `${begin}${label}${tail}\nsynthetic-body\n`);
      const run = check();
      expect(run.status, label).toBe(1);
      expect(run.stderr).toBe('check-bundle: "assets/key.txt": contenido con patrón de secreto\n');
    }
  });

  it("fails on a symlink to a sibling directory that only shares the bundle name prefix", () => {
    mkdirSync(path.join(workDir, ".open-next-evil"));
    link("server-functions/sibling", "../../.open-next-evil");
    const run = check();
    expect(run.status).toBe(1);
    expect(run.stderr).toBe('check-bundle: "server-functions/sibling": symlink fuera del bundle\n');
  });

  it("fails on a symlink that escapes through another internal symlink, judged by its real target", () => {
    link("a/up", "..");
    link("a/out", "up/..");
    const run = check();
    expect(run.status).toBe(1);
    expect(run.stderr).toBe('check-bundle: "a/out": symlink fuera del bundle\n');
  });

  it("fails on every link of a chain whose last hop leaves the bundle", () => {
    writeFileSync(path.join(workDir, "outside.txt"), "x");
    link("server-functions/first", "second");
    link("server-functions/second", "../../outside.txt");
    const run = check();
    expect(run.status).toBe(1);
    expect(run.stderr).toBe(
      'check-bundle: "server-functions/first": symlink fuera del bundle\n' +
        'check-bundle: "server-functions/second": symlink fuera del bundle\n',
    );
  });

  it("fails closed on a dangling symlink and on a symlink cycle, even inside the bundle", () => {
    link("server-functions/default/ghost", "missing.js");
    link("server-functions/ping", "pong");
    link("server-functions/pong", "ping");
    const run = check();
    expect(run.status).toBe(1);
    expect(run.stderr).toBe(
      'check-bundle: "server-functions/default/ghost": symlink colgante o en ciclo\n' +
        'check-bundle: "server-functions/ping": symlink colgante o en ciclo\n' +
        'check-bundle: "server-functions/pong": symlink colgante o en ciclo\n',
    );
  });

  it("fails on hardlinked files, inside the bundle or shared with a file outside it", () => {
    mkdirSync(path.join(bundle, "assets"));
    linkSync(path.join(bundle, "server-functions/default/index.mjs"), path.join(bundle, "assets/copy.mjs"));
    writeFileSync(path.join(workDir, "outside.txt"), "x");
    linkSync(path.join(workDir, "outside.txt"), path.join(bundle, "server-functions/out.txt"));
    const run = check();
    expect(run.status).toBe(1);
    expect(run.stderr).toBe(
      'check-bundle: "assets/copy.mjs": hardlink no permitido\n' +
        'check-bundle: "server-functions/default/index.mjs": hardlink no permitido\n' +
        'check-bundle: "server-functions/out.txt": hardlink no permitido\n',
    );
  });

  it("does not descend into an internal symlink loop", () => {
    link("server-functions/default/loop", ".");
    const run = check();
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
  });

  it("fails on a symlink with a forbidden name even if it points inside", () => {
    link("server-functions/default/.env", "index.mjs");
    const run = check();
    expect(run.status).toBe(1);
    expect(run.stderr).toBe('check-bundle: "server-functions/default/.env": nombre de archivo prohibido\n');
  });

  it("reports every violation, matching forbidden extensions case-insensitively, with nothing on stdout", () => {
    write("a/b/c/CERT.PEM", "x");
    write("assets/z.js", `"${syntheticAccessKeyId}"`);
    const run = check();
    expect(run.status).toBe(1);
    expect(run.stderr).toBe(
      'check-bundle: "a/b/c/CERT.PEM": nombre de archivo prohibido\n' +
        'check-bundle: "assets/z.js": contenido con patrón de secreto\n',
    );
    expect(run.stdout).toBe("");
  });

  it("escapes paths so a hostile file name cannot start a workflow command line", () => {
    write("assets/evil\n::warning::x.pem", "x");
    const run = check();
    expect(run.status).toBe(1);
    expect(run.stderr).toBe('check-bundle: "assets/evil\\n::warning::x.pem": nombre de archivo prohibido\n');
    expect(run.stderr.split("\n").some((line) => line.startsWith("::"))).toBe(false);
  });

  it("fails on an entry that is neither a regular file, a directory nor a symlink, without blocking on it", () => {
    execFileSync("mkfifo", [path.join(bundle, "assets-pipe")]);
    const run = check();
    expect(run.status).toBe(1);
    expect(run.stderr).toBe('check-bundle: "assets-pipe": tipo de archivo no permitido\n');
  });

  it("fails when open-next.output.json is not a regular file", () => {
    rmSync(path.join(bundle, "open-next.output.json"));
    mkdirSync(path.join(bundle, "open-next.output.json"));
    expect(check().stderr).toBe("check-bundle: falta open-next.output.json\n");

    rmSync(path.join(bundle, "open-next.output.json"), { recursive: true });
    write("real-output.json", "{}");
    link("open-next.output.json", "real-output.json");
    const run = check();
    expect(run.status).toBe(1);
    expect(run.stderr).toBe("check-bundle: falta open-next.output.json\n");
  });

  it("fails closed when the bundle path is missing, does not exist, is a file or is a symlink", () => {
    const missing = check([]);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toBe("check-bundle: falta la ruta del bundle\n");

    const absent = check([path.join(workDir, "nope")]);
    expect(absent.status).toBe(1);
    expect(absent.stderr).toBe("check-bundle: el bundle no existe\n");

    const file = path.join(workDir, "plain-file");
    writeFileSync(file, "x");
    const notDir = check([file]);
    expect(notDir.status).toBe(1);
    expect(notDir.stderr).toBe("check-bundle: la raíz del bundle no es un directorio\n");

    const rootLink = path.join(workDir, "linked-bundle");
    symlinkSync(bundle, rootLink);
    const linked = check([rootLink]);
    expect(linked.status).toBe(1);
    expect(linked.stderr).toBe("check-bundle: la raíz del bundle no es un directorio\n");
  });

  describe("--tar-archive", () => {
    const POSIX_MAGIC = "ustar\x0000";
    const GNU_MAGIC = "ustar  \0";

    type HeaderFormat = { magic?: string; prefix?: string };
    type TarMember = HeaderFormat & { name: string; type?: string; linkname?: string; body?: string | Buffer };

    const tarHeader = (
      name: string,
      type: string,
      size: number,
      linkname: string,
      { magic = POSIX_MAGIC, prefix = "" }: HeaderFormat = {},
    ): Buffer => {
      const header = Buffer.alloc(512);
      header.write(name, 0, 100, "utf8");
      header.write(type === "5" ? "0000755\0" : "0000644\0", 100);
      header.write("0000000\0", 108);
      header.write("0000000\0", 116);
      header.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
      header.write("00000000000\0", 136);
      header.write(" ".repeat(8), 148);
      header.write(type, 156);
      header.write(linkname, 157, 100, "utf8");
      header.write(magic, 257, 8, "latin1");
      header.write(prefix, 345, 155, "utf8");
      const checksum = header.reduce((sum, byte) => sum + byte, 0);
      header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148);
      return header;
    };

    const member = ({ name, type = "0", linkname = "", body = "", ...format }: TarMember): Buffer => {
      const data = typeof body === "string" ? Buffer.from(body) : body;
      const padding = Buffer.alloc((512 - (data.length % 512)) % 512);
      return Buffer.concat([tarHeader(name, type, data.length, linkname, format), data, padding]);
    };

    const gnuLong = (type: "L" | "K", value: string): Buffer =>
      member({ name: "././@LongLink", type, body: `${value}\0`, magic: GNU_MAGIC });

    const paxRecord = (key: string, value: string): string => {
      const rest = ` ${key}=${value}\n`;
      let length = rest.length;
      while (`${length}${rest}`.length !== length) length = `${length}${rest}`.length;
      return `${length}${rest}`;
    };

    const pax = (records: Record<string, string>): Buffer =>
      member({
        name: "PaxHeader",
        type: "x",
        body: Object.entries(records)
          .map(([key, value]) => paxRecord(key, value))
          .join(""),
      });

    const END_OF_ARCHIVE = Buffer.alloc(1024);

    const writeArchive = (members: Buffer[], end: Buffer = END_OF_ARCHIVE): string => {
      const archive = path.join(workDir, "open-next.tgz");
      writeFileSync(archive, gzipSync(Buffer.concat([...members, end])));
      return archive;
    };

    const checkArchive = (members: Buffer[]): ScriptRun => check(["--tar-archive", writeArchive(members)]);

    const systemTar = (): string => {
      const archive = path.join(workDir, "system.tgz");
      // --no-xattrs es el default de GNU tar en el runner; bsdtar escribe SCHILY.xattr binarios, con NUL.
      execFileSync("tar", ["--no-xattrs", "-C", workDir, "-czf", archive, ".open-next"], {
        env: { PATH: process.env.PATH ?? "", COPYFILE_DISABLE: "1" },
      });
      return archive;
    };

    const directory = (name: string): Buffer => member({ name, type: "5" });
    const file = (name: string): Buffer => member({ name, body: "export {};\n" });
    const symlink = (name: string, linkname: string): Buffer => member({ name, type: "2", linkname });

    it("passes on the system tar of a bundle with pnpm-style relative symlinks", () => {
      write("server-functions/default/node_modules/.pnpm/next@1.0.0/node_modules/next/index.js", "export {};\n");
      link("server-functions/default/node_modules/next", ".pnpm/next@1.0.0/node_modules/next");
      link("server-functions/default/node_modules/.pnpm/next@1.0.0/node_modules/dep", "../../dep@2.0.0/node_modules/dep");
      write("server-functions/default/node_modules/.pnpm/dep@2.0.0/node_modules/dep/index.js", "export {};\n");
      const run = check(["--tar-archive", systemTar()]);
      expect(run.stderr).toBe("");
      expect(run.status).toBe(0);
    });

    it("reads long names and names with ' -> ' or ' link to ' from the system tar, judging the real link target", () => {
      write(`${"n".repeat(70)}/${"m".repeat(70)}/a -> b link to c.js`, "export {};\n");
      link("server-functions/arrow -> x", "default/index.mjs");
      expect(check(["--tar-archive", systemTar()]).status).toBe(0);

      link("server-functions/evil -> default/index.mjs", "../../../outside");
      const run = check(["--tar-archive", systemTar()]);
      expect(run.status).toBe(1);
      expect(run.stderr).toMatch(/^check-bundle: entrada \d+ del tar: symlink fuera de \.open-next\/\n$/);
    });

    it("rejects the hardlink entry that the system tar writes for a hardlinked file", () => {
      linkSync(path.join(bundle, "server-functions/default/index.mjs"), path.join(bundle, "twin.mjs"));
      const run = check(["--tar-archive", systemTar()]);
      expect(run.status).toBe(1);
      expect(run.stderr).toMatch(/^check-bundle: entrada \d+ del tar: hardlink no permitido\n$/);
    });

    it("rejects absolute paths, .. segments and names outside .open-next/, by entry number only", () => {
      const run = checkArchive(
        [
          ".open-next/ok.js",
          "/etc/passwd",
          ".open-next/../outside",
          "other/file",
          "./.open-next/x",
          "..",
          ".open-next-evil/x",
          ".open-next/a/../../b",
        ].map(file),
      );
      expect(run.status).toBe(1);
      expect(run.stderr).toBe(
        [2, 3, 4, 5, 6, 7, 8].map((entry) => `check-bundle: entrada ${entry} del tar fuera de .open-next/\n`).join(""),
      );
      expect(run.stderr).not.toContain("passwd");
    });

    it("accepts relative symlinks that stay inside .open-next/ and directory entries", () => {
      const run = checkArchive([
        directory(".open-next/"),
        file(".open-next/server/x.js"),
        symlink(".open-next/ok", "server/x.js"),
        symlink(".open-next/n/m", "../ok"),
        symlink(".open-next/self", "."),
      ]);
      expect(run.stderr).toBe("");
      expect(run.status).toBe(0);
    });

    it("rejects symlinks with an absolute, empty or escaping target, without printing it", () => {
      const run = checkArchive([
        symlink(".open-next/a", "/etc/passwd"),
        symlink(".open-next/b", "../outside"),
        symlink(".open-next/c/d", "../../.open-next-evil"),
        symlink(".open-next/e", ""),
        symlink(".open-next/f", ".."),
      ]);
      expect(run.status).toBe(1);
      expect(run.stderr).toBe(
        [1, 2, 3, 4, 5].map((entry) => `check-bundle: entrada ${entry} del tar: symlink fuera de .open-next/\n`).join(""),
      );
      expect(run.stderr).not.toContain("passwd");
    });

    it("rejects names with an empty segment in the middle but keeps the trailing slash of directories", () => {
      const run = checkArchive([directory(".open-next/dir/"), file(".open-next//s/x.js"), file(".open-next/a//b.js")]);
      expect(run.status).toBe(1);
      expect(run.stderr).toBe(
        [2, 3].map((entry) => `check-bundle: entrada ${entry} del tar: ruta con segmentos vacíos\n`).join(""),
      );
    });

    // Destino léxico dentro del bundle, pero tar lo resolvería siguiendo el symlink c.
    it("rejects a symlink whose target goes through another symlink of the archive", () => {
      const run = checkArchive([symlink(".open-next/c", "."), symlink(".open-next/a", "c/../x")]);
      expect(run.status).toBe(1);
      expect(run.stderr).toBe("check-bundle: entrada 2 del tar: destino a través de un symlink\n");
    });

    it("still accepts a symlink that names another symlink directly", () => {
      const run = checkArchive([file(".open-next/real.js"), symlink(".open-next/b", "real.js"), symlink(".open-next/a", "b")]);
      expect(run.stderr).toBe("");
      expect(run.status).toBe(0);
    });

    it("stops decompressing past the size limit instead of exhausting memory", () => {
      // Miembros gzip concatenados: ~0,5 MB en disco que se expanden a 513 MiB de ceros.
      const chunk = gzipSync(Buffer.alloc(1024 * 1024));
      const archive = path.join(workDir, "bomb.tgz");
      writeFileSync(archive, Buffer.concat(Array(513).fill(chunk)));
      const run = check(["--tar-archive", archive]);
      expect(run.status).toBe(1);
      expect(run.stderr).toBe("check-bundle: no se pudo leer el tar\n");
    });

    it("rejects hardlink entries even when their target is inside .open-next/", () => {
      const run = checkArchive([file(".open-next/a.js"), member({ name: ".open-next/b.js", type: "1", linkname: ".open-next/a.js" })]);
      expect(run.status).toBe(1);
      expect(run.stderr).toBe("check-bundle: entrada 2 del tar: hardlink no permitido\n");
    });

    it("rejects any entry whose path goes through a symlink entry, before or after it", () => {
      const run = checkArchive([
        file(".open-next/early/x.js"),
        symlink(".open-next/early", "sub"),
        symlink(".open-next/late", "sub"),
        file(".open-next/late/y.js"),
        file(".open-next/lateral.js"),
      ]);
      expect(run.status).toBe(1);
      expect(run.stderr).toBe(
        "check-bundle: entrada 1 del tar: ruta a través de un symlink\n" +
          "check-bundle: entrada 4 del tar: ruta a través de un symlink\n",
      );
    });

    it.each([
      ["a character device", "3"],
      ["a block device", "4"],
      ["a fifo", "6"],
      ["a contiguous file", "7"],
      ["a global pax header", "g"],
      ["an unknown type", "Z"],
    ])("rejects %s entry", (_label, type) => {
      const run = checkArchive([file(".open-next/a.js"), member({ name: ".open-next/dev", type })]);
      expect(run.status).toBe(1);
      expect(run.stderr).toBe("check-bundle: entrada 2 del tar: tipo de entrada no permitido\n");
    });

    it("honors GNU long names and long link names instead of the truncated header", () => {
      const deep = `.open-next/${"d".repeat(120)}/index.js`;
      const run = checkArchive([
        gnuLong("L", deep),
        file(".open-next/short"),
        gnuLong("L", "../evil"),
        file(".open-next/hidden"),
        gnuLong("K", "/etc/passwd"),
        symlink(".open-next/l", "ok"),
      ]);
      expect(run.status).toBe(1);
      expect(run.stderr).toBe(
        "check-bundle: entrada 2 del tar fuera de .open-next/\n" +
          "check-bundle: entrada 3 del tar: symlink fuera de .open-next/\n",
      );
    });

    it("honors pax path and linkpath records instead of the header fields", () => {
      const run = checkArchive([
        pax({ path: `.open-next/${"p".repeat(150)}.js` }),
        file(".open-next/short"),
        pax({ path: "/etc/passwd" }),
        file(".open-next/hidden"),
        pax({ linkpath: "../../outside" }),
        symlink(".open-next/l", "ok"),
      ]);
      expect(run.status).toBe(1);
      expect(run.stderr).toBe(
        "check-bundle: entrada 2 del tar fuera de .open-next/\n" +
          "check-bundle: entrada 3 del tar: symlink fuera de .open-next/\n",
      );
    });

    describe("headers that tar reads differently than a naive parser", () => {
      const AMBIGUOUS = "check-bundle: el tar tiene headers que tar podría leer distinto\n";
      const base = [directory(".open-next/"), file(".open-next/open-next.output.json")];
      const bodyHiding = (name: string): Buffer => Buffer.concat([tarHeader(name, "0", 0, ""), Buffer.alloc(512)]);

      // El fixture solo prueba algo si el tar del sistema de verdad saca el miembro fuera de .open-next/.
      const systemTarLists = (archive: string, name: string): boolean =>
        execFileSync("tar", ["-tzf", archive], { encoding: "utf8" }).split("\n").includes(name);

      const expectAmbiguous = (members: Buffer[], escapedName?: string): void => {
        const archive = writeArchive([...base, ...members]);
        if (escapedName) expect(systemTarLists(archive, escapedName)).toBe(true);
        const run = check(["--tar-archive", archive]);
        expect(run.stderr).toBe(AMBIGUOUS);
        expect(run.status).toBe(1);
      };

      it("fails closed on a non-empty prefix under GNU magic, which tar ignores", () => {
        expectAmbiguous([member({ name: "escaped.txt", magic: GNU_MAGIC, prefix: ".open-next", body: "x" })], "escaped.txt");
      });

      it("reads the prefix only under POSIX ustar magic with version 00 and rejects any other magic", () => {
        const posix = checkArchive([...base, member({ name: "a.js", prefix: ".open-next", body: "x" })]);
        expect(posix.stderr).toBe("");
        expect(posix.status).toBe(0);
        const gnu = checkArchive([...base, member({ name: ".open-next/b.js", magic: GNU_MAGIC, body: "x" })]);
        expect(gnu.stderr).toBe("");
        expect(gnu.status).toBe(0);

        expectAmbiguous([member({ name: "a.js", magic: "ustar\0  ", prefix: ".open-next" })]);
        expectAmbiguous([member({ name: ".open-next/v7.js", magic: "\0".repeat(8) })]);
      });

      it("fails closed when a pax path and a GNU long name describe the same member, in either order", () => {
        expectAmbiguous(
          [pax({ path: "escaped-pax.txt" }), gnuLong("L", ".open-next/inside.txt"), member({ name: ".open-next/stub", body: "x" })],
          "escaped-pax.txt",
        );
        expectAmbiguous([gnuLong("L", ".open-next/inside.txt"), pax({ path: "escaped-pax.txt" }), file(".open-next/stub")]);
        expectAmbiguous([pax({ linkpath: "../../outside" }), gnuLong("K", "ok"), symlink(".open-next/l", "ok")]);
      });

      it("fails closed on repeated metadata headers for the same member", () => {
        expectAmbiguous([gnuLong("L", ".open-next/a"), gnuLong("L", "outside"), file(".open-next/stub")]);
        expectAmbiguous([pax({ path: ".open-next/a" }), pax({ path: "outside" }), file(".open-next/stub")]);
      });

      it("fails closed on a pax size record that would hide a member inside another one's body", () => {
        expectAmbiguous([pax({ size: "0" }), member({ name: ".open-next/a", body: bodyHiding("escaped-size.txt") })], "escaped-size.txt");
      });

      const paxWithLength = (format: (length: number) => string | undefined): Buffer => {
        for (let padding = 0; padding < 20; padding += 1) {
          const rest = ` path=.open-next/${"i".repeat(padding)}.txt\n`;
          for (let length = rest.length + 1; length <= rest.length + 6; length += 1) {
            const text = format(length);
            if (text !== undefined && text.length + rest.length === length) {
              return member({ name: "PaxHeader", type: "x", body: `${text}${rest}` });
            }
          }
        }
        throw new Error("no record length fits the format");
      };

      it.each([
        ["hexadecimal", (length: number) => `0x${length.toString(16)}`, true],
        ["a signed number", (length: number) => `+${length}`, true],
        ["an exponent", (length: number) => (length % 10 === 0 ? `${length / 10}e1` : undefined), true],
        ["a zero-padded number", (length: number) => `0${length}`, false],
      ])("fails closed on a pax record length written as %s, which tar does not read as a record", (_label, format, tarIgnoresIt) => {
        const archive = writeArchive([...base, paxWithLength(format), member({ name: "escaped-length.txt", body: "x" })]);
        if (tarIgnoresIt) {
          expect(spawnSync("tar", ["-tzf", archive], { encoding: "utf8" }).stdout.split("\n")).toContain("escaped-length.txt");
        }
        const run = check(["--tar-archive", archive]);
        expect(run.stderr).toBe("check-bundle: el tar está corrupto o truncado\n");
        expect(run.status).toBe(1);
      });

      it("fails closed on a NUL inside a pax path, where tar cuts the name", () => {
        expectAmbiguous([pax({ path: ".open-next/ok\0zzz" }), file(".open-next/stub")], ".open-next/ok");
      });

      it("fails closed on a NUL inside a pax linkpath, where tar cuts the target", () => {
        const members = [pax({ linkpath: "..\0/.open-next/x" }), symlink(".open-next/l", "ok")];
        const extracted = path.join(workDir, "extracted");
        mkdirSync(extracted);
        execFileSync("tar", ["-xzf", writeArchive([...base, ...members]), "-C", extracted]);
        expect(readlinkSync(path.join(extracted, ".open-next/l"))).toBe("..");
        expectAmbiguous(members);
      });

      it("fails closed on a NUL inside a pax key, even under an inert prefix", () => {
        expectAmbiguous([pax({ "SCHILY.xattr.user.x\0": "1" }), file(".open-next/stub")]);
      });

      it("keeps the last of repeated pax records in one header, as tar does", () => {
        const repeated = (first: string, last: string): Buffer =>
          member({ name: "PaxHeader", type: "x", body: paxRecord("path", first) + paxRecord("path", last) });
        const lastInside = writeArchive([...base, repeated("escaped-first.txt", ".open-next/last"), file(".open-next/stub")]);
        expect(systemTarLists(lastInside, ".open-next/last")).toBe(true);
        const inside = check(["--tar-archive", lastInside]);
        expect(inside.stderr).toBe("");
        expect(inside.status).toBe(0);

        const lastOutside = checkArchive([...base, repeated(".open-next/first", "escaped-last.txt"), file(".open-next/stub")]);
        expect(lastOutside.stderr).toBe("check-bundle: entrada 3 del tar fuera de .open-next/\n");
        expect(lastOutside.status).toBe(1);
      });

      it("fails closed on a __proto__ pax key instead of dropping it", () => {
        expectAmbiguous([pax({ ["__proto__"]: "x" }), file(".open-next/stub")]);
      });

      it.each([
        ["a directory", (body: Buffer) => member({ name: ".open-next/d/", type: "5", body }), "escaped-dir.txt"],
        ["a symlink", (body: Buffer) => member({ name: ".open-next/s", type: "2", linkname: "d", body }), "escaped-symlink.txt"],
      ])("fails closed on %s with a size, whose body tar reads as headers", (_label, carrier, escapedName) => {
        expectAmbiguous([carrier(bodyHiding(escapedName))], escapedName);
      });

      it("fails closed on a hardlink with a size, before judging the hardlink", () => {
        expectAmbiguous([member({ name: ".open-next/h", type: "1", linkname: ".open-next/open-next.output.json", body: "x" })]);
      });

      it.each([["hdrcharset", "BINARY"], ["GNU.sparse.size", "0"], ["path", ""]])(
        "fails closed on the pax record %s=%s, outside what the parser reproduces",
        (key, value) => {
          expectAmbiguous([pax({ [key]: value }), file(".open-next/stub")]);
        },
      );

      it.each([
        ["a prefix under GNU magic", () => [member({ name: "escaped.txt", magic: GNU_MAGIC, prefix: ".open-next" })]],
        ["a pax path before a GNU long name", () => [pax({ path: "escaped.txt" }), gnuLong("L", ".open-next/in"), file(".open-next/s")]],
        [
          "a pax size that hides a member",
          () => [pax({ size: "0" }), member({ name: ".open-next/a", body: bodyHiding("escaped.txt") })],
        ],
        ["a directory with a size", () => [member({ name: ".open-next/d/", type: "5", body: bodyHiding("escaped.txt") })]],
      ])("the scan of a fresh extraction catches what the system tar writes outside .open-next/ from %s", (_label, members) => {
        const archive = writeArchive([...base, ...members()]);
        const extracted = path.join(workDir, "extracted");
        mkdirSync(extracted);
        execFileSync("tar", ["-xzf", archive, "-C", extracted]);
        const run = check(["--extracted-root", extracted]);
        expect(run.stderr).toBe("check-bundle: la extracción dejó entradas fuera de .open-next/\n");
        expect(run.status).toBe(1);
      });

      it("accepts the pax records tar writes for times, owners and xattrs", () => {
        const run = checkArchive([
          ...base,
          pax({ mtime: "1792807896.25", "LIBARCHIVE.xattr.com.apple.provenance": "AQ", "SCHILY.xattr.user.x": "" }),
          file(".open-next/a.js"),
          pax({ atime: "1", ctime: "1", uid: "0", gid: "0", uname: "runner", gname: "runner", path: ".open-next/b.js" }),
          file(".open-next/stub"),
        ]);
        expect(run.stderr).toBe("");
        expect(run.status).toBe(0);
      });
    });

    it("fails closed on data after a lone zero block, which tar never reads", () => {
      const run = checkArchive([file(".open-next/a.js"), Buffer.alloc(512), file("escaped-zero.txt")]);
      expect(run.status).toBe(1);
      expect(run.stderr).toBe("check-bundle: el tar está corrupto o truncado\n");
    });

    it("fails closed on a missing argument, an unreadable file or something that is not gzip", () => {
      const noFile = check(["--tar-archive"]);
      expect(noFile.status).toBe(1);
      expect(noFile.stderr).toBe("check-bundle: falta la ruta del tar\n");

      const missing = check(["--tar-archive", path.join(workDir, "missing.tgz")]);
      expect(missing.status).toBe(1);
      expect(missing.stderr).toBe("check-bundle: no se pudo leer el tar\n");

      const plain = path.join(workDir, "plain.tgz");
      writeFileSync(plain, "not gzip");
      const notGzip = check(["--tar-archive", plain]);
      expect(notGzip.status).toBe(1);
      expect(notGzip.stderr).toBe("check-bundle: no se pudo leer el tar\n");
    });

    it("fails closed on an empty archive", () => {
      const run = checkArchive([]);
      expect(run.status).toBe(1);
      expect(run.stderr).toBe("check-bundle: el tar no tiene entradas\n");
    });

    it("fails closed on a bad header checksum, a truncated body or a missing end of archive", () => {
      const tampered = file(".open-next/a.js");
      tampered.write("x", 0);
      const badChecksum = checkArchive([tampered]);
      expect(badChecksum.status).toBe(1);
      expect(badChecksum.stderr).toBe("check-bundle: el tar está corrupto o truncado\n");

      const truncatedBody = member({ name: ".open-next/big.js", body: "x".repeat(2000) }).subarray(0, 1024);
      const truncated = check(["--tar-archive", writeArchive([truncatedBody], Buffer.alloc(0))]);
      expect(truncated.status).toBe(1);
      expect(truncated.stderr).toBe("check-bundle: el tar está corrupto o truncado\n");

      const noEnd = check(["--tar-archive", writeArchive([file(".open-next/a.js")], Buffer.alloc(0))]);
      expect(noEnd.status).toBe(1);
      expect(noEnd.stderr).toBe("check-bundle: el tar está corrupto o truncado\n");
    });
  });

  describe("--extracted-root", () => {
    const OUTSIDE = "check-bundle: la extracción dejó entradas fuera de .open-next/\n";
    const checkRoot = (): ScriptRun => check(["--extracted-root", workDir]);

    it("passes when the extraction holds only a clean .open-next directory", () => {
      const run = checkRoot();
      expect(run.stderr).toBe("");
      expect(run.status).toBe(0);
    });

    it.each([
      ["a file", () => writeFileSync(path.join(workDir, "escaped.txt"), "x")],
      ["a directory", () => mkdirSync(path.join(workDir, "apps"))],
      ["a symlink", () => symlinkSync(".open-next", path.join(workDir, "alias"))],
      ["a hidden file", () => writeFileSync(path.join(workDir, ".npmrc"), "x")],
    ])("fails closed on %s next to .open-next, without printing its name", (_label, plant) => {
      plant();
      const run = checkRoot();
      expect(run.stderr).toBe(OUTSIDE);
      expect(run.status).toBe(1);
    });

    it("scans the extracted .open-next like the bundle check, and rejects it missing or as a symlink", () => {
      write("leak.txt", syntheticPemHeader);
      const dirty = checkRoot();
      expect(dirty.status).toBe(1);
      expect(dirty.stderr).toBe('check-bundle: "leak.txt": contenido con patrón de secreto\n');

      rmSync(bundle, { recursive: true });
      const missing = checkRoot();
      expect(missing.status).toBe(1);
      expect(missing.stderr).toBe("check-bundle: el bundle no existe\n");

      const real = path.join(tmpdir(), `evzla-real-bundle-${process.pid}`);
      mkdirSync(real, { recursive: true });
      try {
        symlinkSync(real, bundle);
        const linked = checkRoot();
        expect(linked.status).toBe(1);
        expect(linked.stderr).toBe("check-bundle: la raíz del bundle no es un directorio\n");
      } finally {
        rmSync(real, { recursive: true, force: true });
      }
    });

    it("fails closed without an extraction directory", () => {
      const noArg = check(["--extracted-root"]);
      expect(noArg.status).toBe(1);
      expect(noArg.stderr).toBe("check-bundle: falta la ruta de la extracción\n");

      const missing = check(["--extracted-root", path.join(workDir, "missing")]);
      expect(missing.status).toBe(1);
      expect(missing.stderr).toBe("check-bundle: no se pudo leer la extracción\n");
    });
  });

  it("passes with an internal pnpm-style relative symlink", () => {
    write("server-functions/default/node_modules/.pnpm/next@1.0.0/node_modules/next/index.js", "export {};\n");
    link("server-functions/default/node_modules/next", ".pnpm/next@1.0.0/node_modules/next");
    const run = check();
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
  });
});

describe("smoke.mjs", () => {
  const TITLE = "<title>EncuéntrameVzla — Buscador de pacientes</title>";
  const BODY_MARKER = "synthetic-body-marker";
  const BUILD_ID = "synthetic-build_01";
  const OTHER_BUILD_ID = "stale-build_00";
  const HTML_PATHS = ["/", "/confianza", "/emergencias"];
  const BROWSER_ACCEPT = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
  const BUILD_ID_FAILURE = "smoke: falta un BUILD_ID válido del build desplegado\n";
  const REVALIDATE_PATH = "/api/revalidate";
  const EMPTY_BODY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

  type Handler = (req: IncomingMessage, res: ServerResponse) => void;
  type Route = Record<string, Handler[]>;

  let server: Server;
  let baseUrl: string;
  let requests: string[];
  let accepts: Record<string, string | undefined>;
  let revalidateCalls: { method?: string; hash?: string | string[]; token?: string | string[]; body: string }[];
  let routes: Route;
  let workDir: string;
  let buildIdFile: string;

  // El payload RSC de Next lleva el build id escapado dentro de un string de JS.
  const rscBuildId = (id: string): string => `<script>self.__next_f.push([1,"0:{\\"b\\":\\"${id}\\"}"])</script>`;
  const page = (status: number, body: string): Handler => (_req, res) => {
    res.writeHead(status, { "content-type": "text/html; charset=utf-8" });
    res.end(body);
  };
  const redirect = (status: number, location: string): Handler => (_req, res) => {
    res.writeHead(status, { location });
    res.end(BODY_MARKER);
  };
  const html = (id: string, head = ""): Handler =>
    page(200, `<html><head>${head}</head><body>${BODY_MARKER}${rscBuildId(id)}</body></html>`);
  const home = (id = BUILD_ID): Handler => html(id, TITLE);
  const adminRedirect = redirect(307, "/admin/login");
  const services = page(200, `<html><body><h1>Ayuda gratuita tras el sismo</h1>${BODY_MARKER}</body></html>`);
  // Emula la Function URL detrás de OAC: 403 si el hash no coincide con el body (firma), 401 de la app sin token.
  const signedRevalidate: Handler = (req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    req.on("end", () => {
      const hash = req.headers["x-amz-content-sha256"];
      const token = req.headers["x-revalidate-token"];
      revalidateCalls.push({ method: req.method, hash, token, body });
      const signed = hash === createHash("sha256").update(body).digest("hex");
      const status = !signed ? 403 : token === undefined ? 401 : 200;
      res.writeHead(status, { "content-type": "application/json", "x-synthetic-header": BODY_MARKER });
      res.end(JSON.stringify({ ok: false, marker: BODY_MARKER }));
    });
  };
  const ALL_PATHS = [
    "GET /",
    "GET /confianza",
    "GET /emergencias",
    "GET /admin",
    "GET /servicios",
    "GET /__smoke-no-existe",
    `POST ${REVALIDATE_PATH}`,
  ];
  const attemptLines = (smokePath: string, status: string, attempts: number, reason = ""): string =>
    Array.from({ length: attempts }, (_, n) => `smoke: ${smokePath} ${status} intento ${n + 1}/${attempts}${reason}\n`).join("");
  const staleLines = (smokePath: string, count: number): string =>
    Array.from({ length: count }, (_, n) => `smoke: ${smokePath} 200 intento ${n + 1}/18: build id distinto\n`).join("");

  // spawnSync bloquearía el event loop del servidor local; el smoke corre asíncrono.
  const smoke = (args: string[] = [baseUrl, buildIdFile], env: Record<string, string> = {}): Promise<ScriptRun> =>
    new Promise((resolveRun) => {
      const child = spawn(process.execPath, [path.join(scriptsDir, "smoke.mjs"), ...args], {
        env: { PATH: process.env.PATH ?? "", SMOKE_RETRY_DELAY_MS: "1", SMOKE_REQUEST_TIMEOUT_MS: "300", ...env },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
      child.on("close", (status) => resolveRun({ status, stdout, stderr, output: "" }));
    });

  beforeEach(async () => {
    workDir = mkdtempSync(path.join(tmpdir(), "evzla-smoke-"));
    buildIdFile = path.join(workDir, "BUILD_ID");
    writeFileSync(buildIdFile, `${BUILD_ID}\n`);
    requests = [];
    accepts = {};
    revalidateCalls = [];
    routes = {
      "/": [home()],
      "/confianza": [html(BUILD_ID)],
      "/emergencias": [html(BUILD_ID)],
      "/admin": [adminRedirect],
      "/servicios": [services],
      [REVALIDATE_PATH]: [signedRevalidate],
    };
    server = createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      accepts[req.url ?? ""] = req.headers.accept;
      const handlers = routes[req.url ?? ""] ?? [page(404, BODY_MARKER)];
      const handler = handlers.length > 1 ? handlers.shift() : handlers[0];
      handler?.(req, res);
    });
    await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((closed) => server.close(() => closed()));
    rmSync(workDir, { recursive: true, force: true });
  });

  it("passes when every HTML page carries the deployed build id and the other probes answer as expected (AC-9)", async () => {
    const run = await smoke();
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    expect(requests).toEqual(ALL_PATHS);
    expect(run.stdout).not.toContain(BODY_MARKER);
  });

  // accept forma parte de la clave de caché de ServerCachePolicy: hay que leer la variante de los navegadores.
  it("asks for the HTML pages with a browser Accept header, so it reads the cache entry visitors get", async () => {
    const run = await smoke();
    expect(run.status).toBe(0);
    expect(HTML_PATHS.map((smokePath) => accepts[smokePath])).toEqual(HTML_PATHS.map(() => BROWSER_ACCEPT));
  });

  // Mientras se propaga la invalidación el Lambda arranca en frío: un 503 tardío conserva sus propios 5 intentos.
  it("keeps the retries for an unexpected status after a long stale build id and passes once the page heals", async () => {
    routes["/confianza"] = [...Array<Handler>(6).fill(html(OTHER_BUILD_ID)), page(503, BODY_MARKER), html(BUILD_ID)];
    const run = await smoke();
    expect(run.status).toBe(0);
    expect(run.stderr).toBe(
      staleLines("/confianza", 6) +
        "smoke: /confianza 503 intento 1/5\n",
    );
  });

  it("stops after 5 unexpected statuses that follow a long stale build id, counting them apart from the stale ones", async () => {
    routes["/confianza"] = [...Array<Handler>(6).fill(html(OTHER_BUILD_ID)), page(503, BODY_MARKER)];
    const run = await smoke();
    expect(run.status).toBe(1);
    expect(run.stderr).toBe(
      staleLines("/confianza", 6) +
        attemptLines("/confianza", "503", 5),
    );
  });

  it("counts unexpected statuses across interleaved stale build ids instead of resetting them", async () => {
    const unavailable = page(503, BODY_MARKER);
    const stale = html(OTHER_BUILD_ID);
    routes["/confianza"] = [unavailable, stale, unavailable, stale, unavailable, stale, unavailable, stale, unavailable];
    const run = await smoke();
    expect(run.status).toBe(1);
    expect(run.stderr).toBe(
      [1, 2, 3, 4]
        .map(
          (n) =>
            `smoke: /confianza 503 intento ${n}/5\nsmoke: /confianza 200 intento ${n}/18: build id distinto\n`,
        )
        .join("") + "smoke: /confianza 503 intento 5/5\n",
    );
  });

  it("also recognizes the build id when the payload is not escaped", async () => {
    routes["/confianza"] = [page(200, `<html><body>{"b":"${BUILD_ID}"}</body></html>`)];
    const run = await smoke();
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
  });

  // Nunca el buscador con término: no deja filas en search_log ni manda correos. /api/revalidate va sin token.
  it("exports only read-only paths without query strings, and /api/revalidate as the only /api probe (AC-11)", () => {
    const listed = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const m = await import(${JSON.stringify(path.join(scriptsDir, "smoke.mjs"))}); process.stdout.write(JSON.stringify(m.SMOKE_PATHS));`,
      ],
      { encoding: "utf8" },
    );
    const paths = JSON.parse(listed) as string[];
    expect(paths).toEqual(["/", "/confianza", "/emergencias", "/admin", "/servicios", "/__smoke-no-existe", REVALIDATE_PATH]);
    expect(paths.some((p) => p.includes("?"))).toBe(false);
    expect(paths.filter((p) => p.startsWith("/api"))).toEqual([REVALIDATE_PATH]);
  });

  it.each(HTML_PATHS)(
    "fails on %s serving another build id after 18 attempts, naming the path but never the served id or the body (AC-10, S-4)",
    async (smokePath) => {
      routes[smokePath] = [smokePath === "/" ? home(OTHER_BUILD_ID) : html(OTHER_BUILD_ID)];
      const run = await smoke();
      expect(run.status).toBe(1);
      expect(run.stderr).toBe(attemptLines(smokePath, "200", 18, ": build id distinto"));
      expect(run.stdout + run.stderr).not.toContain(OTHER_BUILD_ID);
      expect(run.stdout + run.stderr).not.toContain(BODY_MARKER);
    },
  );

  it.each(HTML_PATHS)("fails on %s after 5 attempts when the page carries no build id (AC-10)", async (smokePath) => {
    routes[smokePath] = [page(200, `<html><head>${TITLE}</head><body>${BODY_MARKER}</body></html>`)];
    const run = await smoke();
    expect(run.status).toBe(1);
    expect(run.stderr).toBe(attemptLines(smokePath, "200", 5, ": build id ausente"));
    expect(run.stdout + run.stderr).not.toContain(BODY_MARKER);
  });

  it("waits for the invalidation to propagate and passes once the new build id is served", async () => {
    routes["/confianza"] = [html(OTHER_BUILD_ID), html(OTHER_BUILD_ID), html(BUILD_ID)];
    const run = await smoke();
    expect(run.status).toBe(0);
    expect(run.stderr).toBe(
      "smoke: /confianza 200 intento 1/18: build id distinto\nsmoke: /confianza 200 intento 2/18: build id distinto\n",
    );
  });

  // Solo el build id viejo justifica esperar la propagación: un status inesperado corta en 5.
  it("fails after 5 attempts on / with an unexpected status, printing path, status and attempt but never the body", async () => {
    routes["/"] = [page(404, BODY_MARKER)];
    const run = await smoke();
    expect(run.status).toBe(1);
    expect(run.stderr).toBe(attemptLines("/", "404", 5));
    expect(run.stdout + run.stderr).not.toContain(BODY_MARKER);
    expect(requests).toEqual(Array(5).fill("GET /"));
  });

  it("retries until the site answers and passes within the attempts", async () => {
    routes["/"] = [page(503, BODY_MARKER), page(503, BODY_MARKER), home()];
    const run = await smoke();
    expect(run.status).toBe(0);
    expect(run.stderr).toBe("smoke: / 503 intento 1/5\nsmoke: / 503 intento 2/5\n");
    expect(requests).toEqual(["GET /", "GET /", ...ALL_PATHS]);
  });

  it("fails when / is 200 without the stable title", async () => {
    routes["/"] = [page(200, `<html><head><title>Otro sitio</title></head><body>${rscBuildId(BUILD_ID)}</body></html>`)];
    const run = await smoke();
    expect(run.status).toBe(1);
    expect(run.stderr).toBe(attemptLines("/", "200", 5, ": título ausente"));
    expect(run.stdout + run.stderr).not.toContain("Otro sitio");
  });

  it("fails when /admin is not a redirect or does not point to /admin/login", async () => {
    routes["/admin"] = [page(404, BODY_MARKER)];
    const notFound = await smoke();
    expect(notFound.status).toBe(1);
    expect(notFound.stderr).toBe(attemptLines("/admin", "404", 5));

    routes["/admin"] = [page(200, BODY_MARKER)];
    const served = await smoke();
    expect(served.status).toBe(1);
    expect(served.stderr).toContain("smoke: /admin 200 intento 5/5\n");

    routes["/admin"] = [redirect(307, "/admin/login-elsewhere")];
    const elsewhere = await smoke();
    expect(elsewhere.status).toBe(1);
    expect(elsewhere.stderr).toContain("smoke: /admin 307 intento 1/5: redirección inesperada\n");
    expect(elsewhere.stderr).not.toContain("login-elsewhere");

    routes["/admin"] = [redirect(302, "")];
    const empty = await smoke();
    expect(empty.status).toBe(1);
    expect(empty.stderr).toContain("smoke: /admin 302 intento 1/5: redirección inesperada\n");
    expect(requests).not.toContain("GET /admin/login");
  });

  it("accepts an absolute Location whose path is /admin/login", async () => {
    routes["/admin"] = [redirect(308, `${baseUrl}/admin/login?next=%2Fadmin`)];
    const run = await smoke();
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    expect(requests).toEqual(ALL_PATHS);
  });

  it("fails when /admin redirects to /admin/login on another origin", async () => {
    routes["/admin"] = [redirect(307, "https://other.example/admin/login")];
    const run = await smoke();
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("smoke: /admin 307 intento 1/5: redirección inesperada\n");
    expect(run.stderr).not.toContain("other.example");
  });

  it("fails when /servicios is not 200 or lacks its stable text, never printing the body", async () => {
    routes["/servicios"] = [page(500, BODY_MARKER)];
    const broken = await smoke();
    expect(broken.status).toBe(1);
    expect(broken.stderr).toBe(attemptLines("/servicios", "500", 5));

    routes["/servicios"] = [page(200, `<html><body>${BODY_MARKER}</body></html>`)];
    const empty = await smoke();
    expect(empty.status).toBe(1);
    expect(empty.stderr).toContain("smoke: /servicios 200 intento 1/5: texto ausente\n");
    expect(empty.stdout + empty.stderr).not.toContain(BODY_MARKER);
  });

  it("fails when the 404 probe does not answer 404", async () => {
    routes["/__smoke-no-existe"] = [page(200, BODY_MARKER)];
    const run = await smoke();
    expect(run.status).toBe(1);
    expect(run.stderr).toBe(attemptLines("/__smoke-no-existe", "200", 5));
    expect(run.stdout + run.stderr).not.toContain(BODY_MARKER);
  });

  // 401 prueba que la firma SigV4 de un POST pasó por OAC y que la app rechazó por falta de token (AC-M5).
  it("probes POST /api/revalidate with an empty body, its SHA-256 and no revalidation token", async () => {
    const run = await smoke();
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    expect(revalidateCalls).toEqual([{ method: "POST", hash: EMPTY_BODY_SHA256, token: undefined, body: "" }]);
  });

  it("fails after 5 attempts when /api/revalidate answers 403, naming a SigV4 failure but never the body or headers", async () => {
    routes[REVALIDATE_PATH] = [page(403, BODY_MARKER)];
    const run = await smoke();
    expect(run.status).toBe(1);
    expect(run.stderr).toBe(attemptLines(REVALIDATE_PATH, "403", 5, ": firma SigV4 rechazada"));
    expect(run.stdout + run.stderr).not.toContain(BODY_MARKER);
  });

  it.each([200, 503, 404])("fails when /api/revalidate answers %i instead of exactly 401", async (status) => {
    routes[REVALIDATE_PATH] = [page(status, BODY_MARKER)];
    const run = await smoke();
    expect(run.status).toBe(1);
    expect(run.stderr).toBe(attemptLines(REVALIDATE_PATH, String(status), 5));
    expect(run.stdout + run.stderr).not.toContain(BODY_MARKER);
  });

  it("recovers when /api/revalidate turns from 403 to 401 within the attempts", async () => {
    routes[REVALIDATE_PATH] = [page(403, BODY_MARKER), signedRevalidate];
    const run = await smoke();
    expect(run.status).toBe(0);
    expect(run.stderr).toBe(`smoke: ${REVALIDATE_PATH} 403 intento 1/5: firma SigV4 rechazada\n`);
  });

  it("treats a request that never answers as a failed attempt and ends red after 5 on /", async () => {
    routes["/"] = [() => undefined];
    const run = await smoke();
    expect(run.status).toBe(1);
    expect(run.stderr).toBe(attemptLines("/", "sin-respuesta", 5));
    expect(requests).toEqual(Array(5).fill("GET /"));
  });

  it("fails closed without a valid http(s) base URL and makes no request", async () => {
    for (const args of [[], ["not a url", buildIdFile], ["ftp://127.0.0.1/", buildIdFile]]) {
      const run = await smoke(args);
      expect(run.status).toBe(1);
      expect(run.stderr).toBe("smoke: falta la URL base http(s) del sitio\n");
    }
    expect(requests).toEqual([]);
  });

  it("fails closed without a valid build id file, never printing its path, and makes no request", async () => {
    const missing = await smoke([baseUrl]);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toBe(BUILD_ID_FAILURE);

    const absent = await smoke([baseUrl, path.join(workDir, "missing")]);
    expect(absent.status).toBe(1);
    expect(absent.stderr).toBe(BUILD_ID_FAILURE);

    for (const content of ["a b", 'a"b', "a".repeat(65), "\n"]) {
      writeFileSync(buildIdFile, content);
      const run = await smoke();
      expect(run.status).toBe(1);
      expect(run.stderr).toBe(BUILD_ID_FAILURE);
      expect(run.stderr).not.toContain(workDir);
    }
    expect(requests).toEqual([]);
  });
});

describe("write-summary.mjs", () => {
  const DEPLOY_SHA = "0123456789abcdef0123456789abcdef01234567";
  const DOMAIN = "d1a2b3c4d5e6f7.cloudfront.net";
  const PRIVATE_VALUES = [
    "sa-east-1_SyntheticPool",
    "synthetic-client-id-0000",
    "evzla-synthetic-uploads-bucket",
    "arn:aws:lambda:sa-east-1:000000000000:function:synthetic",
  ];

  let workDir: string;
  let summaryFile: string;
  let outputsFile: string;

  const writeOutputs = (evzlaStack: Record<string, string>): void => {
    const outputs = {
      EvzlaStack: {
        UserPoolId: PRIVATE_VALUES[0],
        UserPoolClientId: PRIVATE_VALUES[1],
        UploadsBucketName: PRIVATE_VALUES[2],
        ServerFunctionArn: PRIVATE_VALUES[3],
        ...evzlaStack,
      },
    };
    writeFileSync(outputsFile, JSON.stringify(outputs));
  };

  const writeSummary = (env: Record<string, string> = {}, args: string[] = [outputsFile]): ScriptRun => {
    const result = spawnSync(process.execPath, [path.join(scriptsDir, "write-summary.mjs"), ...args], {
      cwd: workDir,
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", GITHUB_STEP_SUMMARY: summaryFile, DEPLOY_SHA, ...env },
      timeout: 30_000,
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, output: readFileSync(summaryFile, "utf8") };
  };

  const expectNoPrivateValue = (run: ScriptRun): void => {
    for (const value of PRIVATE_VALUES) {
      expect(run.output).not.toContain(value);
      expect(run.stdout).not.toContain(value);
      expect(run.stderr).not.toContain(value);
    }
  };

  beforeEach(() => {
    workDir = mkdtempSync(path.join(tmpdir(), "evzla-write-summary-"));
    summaryFile = path.join(workDir, "step-summary.md");
    outputsFile = path.join(workDir, "cdk-outputs.json");
    writeFileSync(summaryFile, "");
    writeOutputs({ CloudFrontDomain: DOMAIN });
  });

  afterEach(() => rmSync(workDir, { recursive: true, force: true }));

  it("writes only the deployed SHA and the CloudFront domain to the step summary", () => {
    const run = writeSummary();
    expect(run.status).toBe(0);
    expect(run.output).toBe(`## Deploy de producción\n\n- SHA: \`${DEPLOY_SHA}\`\n- CloudFront: \`${DOMAIN}\`\n`);
    expect(run.stdout).toBe("");
    expect(run.stderr).toBe("");
    expectNoPrivateValue(run);
  });

  it("appends to an existing step summary without replacing it", () => {
    writeFileSync(summaryFile, "previous step\n");
    const run = writeSummary();
    expect(run.status).toBe(0);
    expect(run.output.startsWith("previous step\n")).toBe(true);
    expect(run.output).toContain(DEPLOY_SHA);
  });

  it("fails closed without writing when CloudFrontDomain is missing", () => {
    writeOutputs({});
    const run = writeSummary();
    expect(run.status).toBe(1);
    expect(run.stderr).toBe("write-summary: falta EvzlaStack.CloudFrontDomain válido en el archivo de outputs\n");
    expect(run.output).toBe("");
    expectNoPrivateValue(run);
  });

  it("rejects a CloudFrontDomain that is not a CloudFront hostname, so nothing else can ride into the summary", () => {
    for (const domain of [`${DOMAIN}\n- UserPoolId: ${PRIVATE_VALUES[0]}`, "evil.example.com", `${DOMAIN}\``, ""]) {
      writeOutputs({ CloudFrontDomain: domain });
      const run = writeSummary();
      expect(run.status).toBe(1);
      expect(run.output).toBe("");
      expectNoPrivateValue(run);
    }
  });

  it("fails closed without echoing the file when the outputs are not valid JSON", () => {
    writeFileSync(outputsFile, `{ "EvzlaStack": { "UserPoolId": "${PRIVATE_VALUES[0]}" `);
    const run = writeSummary();
    expect(run.status).toBe(1);
    expect(run.stderr).toBe("write-summary: no se pudo leer el archivo de outputs\n");
    expect(run.output).toBe("");
    expectNoPrivateValue(run);
  });

  it("fails closed when the outputs file is missing or not given", () => {
    for (const args of [[path.join(workDir, "absent.json")], []]) {
      const run = writeSummary({}, args);
      expect(run.status).toBe(1);
      expect(run.output).toBe("");
    }
  });

  it("fails closed when DEPLOY_SHA is not a 40-hex SHA", () => {
    for (const sha of ["", "main", DEPLOY_SHA.toUpperCase(), `${DEPLOY_SHA}\n- injected`]) {
      const run = writeSummary({ DEPLOY_SHA: sha });
      expect(run.status).toBe(1);
      expect(run.stderr).toBe("write-summary: DEPLOY_SHA no es un SHA de 40 hex\n");
      expect(run.output).toBe("");
    }
  });

  it("fails closed when GITHUB_STEP_SUMMARY is not set", () => {
    const run = writeSummary({ GITHUB_STEP_SUMMARY: "" });
    expect(run.status).toBe(1);
    expect(run.stderr).toBe("write-summary: falta GITHUB_STEP_SUMMARY\n");
    expect(run.output).toBe("");
  });
});
