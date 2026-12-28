// Conexiones a la base con el bundle real de OpenNext y un Postgres 18 desechable con TLS y los
// límites por usuario puestos (spec 0034). Requiere Docker, openssl y `pnpm build:aws` antes.
// BUNDLE_APP permite probar otra copia del bundle.
// Todos los datos son ficticios; no toca ninguna base ni cuenta reales.
import { execFileSync, fork, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";

const path = (relative) => fileURLToPath(new URL(relative, import.meta.url));
const APP = process.env.BUNDLE_APP ?? path("../../.open-next/server-functions/default/apps/web/");
const MIGRATIONS = path("../../../../supabase/migrations/");
const LIMITS_SQL = path("../../../../infra/sql/role-connection-limits.sql");
const CONTAINER = `evzla-db-connections-${process.pid}`;
const HOST = "encuentramevzla.test";
const PATIENT = "persona ficticia";
const ORIGIN_SECRET = "origin-secret-de-prueba";
const PUBLIC_LIMIT = 5;
const COPIES = 8;
// 1024 MB de Lambda equivalen a unos 0,58 vCPU.
const LAMBDA_CPUS = "0.58";

const tmp = mkdtempSync(join(tmpdir(), "evzla-db-"));
const copies = new Set();
const servers = new Set();
let failures = 0;

function check(name, ok, detail = "") {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASA " : "FALLA"} ${name}${detail ? ` — ${detail}` : ""}`);
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8" }).trim();
const listen = (server) => {
  servers.add(server);
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
};

function psql(user, db, sql, ...args) {
  const out = spawnSync(
    "docker",
    ["exec", "-i", CONTAINER, "psql", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-U", user, "-d", db, ...args, "-f", "-"],
    { input: sql, encoding: "utf8" },
  );
  if (out.status !== 0) throw new Error(out.stderr);
  return out.stdout;
}

async function startPostgres() {
  execFileSync(
    "openssl",
    ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost",
      "-addext", "subjectAltName=DNS:localhost", "-keyout", join(tmp, "key.pem"), "-out", join(tmp, "cert.pem")],
    { stdio: "ignore" },
  );
  const boot =
    "cp /certs/*.pem /var/lib/postgresql/ && chown postgres /var/lib/postgresql/*.pem && chmod 600 /var/lib/postgresql/key.pem && " +
    "exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/var/lib/postgresql/cert.pem -c ssl_key_file=/var/lib/postgresql/key.pem";
  docker("run", "-d", "--rm", "--name", CONTAINER, "-e", "POSTGRES_PASSWORD=x", "-v", `${tmp}:/certs:ro`,
    "-p", "127.0.0.1::5432", "--entrypoint", "bash", "postgres:18", "-c", boot);
  for (let i = 0; i < 80; i += 1) {
    const up = spawnSync("docker", ["exec", CONTAINER, "psql", "-h", "127.0.0.1", "-U", "postgres", "-c", "select 1"]);
    if (up.status === 0) break;
    await wait(250);
  }
  // Mismo reparto de permisos que producción: maestro sin superusuario y usuarios propios.
  psql("postgres", "postgres", "CREATE ROLE maestro LOGIN CREATEROLE CREATEDB;");
  psql("maestro", "postgres", `
    CREATE ROLE evzla_owner LOGIN PASSWORD 'x'; CREATE ROLE evzla_admin LOGIN PASSWORD 'x';
    CREATE ROLE evzla_public LOGIN PASSWORD 'x'; CREATE ROLE evzla_job LOGIN PASSWORD 'x';
    GRANT evzla_owner TO maestro;
    CREATE DATABASE encuentramevzla OWNER evzla_owner;`);
  const migrations = ["0001_init", "0007_search_patient_rate_limit", "0015_search_patient_exclude_test", "0016_solidarity_services", "0017_solidarity_services_report"]
    .map((name) => readFileSync(join(MIGRATIONS, `${name}.sql`), "utf8"));
  psql("postgres", "encuentramevzla", `
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE EXTENSION pgcrypto; ${migrations.join("\n")}
    REVOKE ALL ON FUNCTION public.search_patient(text, text), public.list_solidarity_services(text, text) FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION public.search_patient(text, text), public.list_solidarity_services(text, text) TO evzla_public;
    ALTER TABLE public.solidarity_services DISABLE ROW LEVEL SECURITY;
    GRANT SELECT ON ALL TABLES IN SCHEMA public TO evzla_admin;
    WITH h AS (INSERT INTO public.hospitals (name, active) VALUES ('Hospital Ficticio', true) RETURNING id),
         p AS (INSERT INTO public.patients (normalized_name, status) VALUES ('${PATIENT}', 'admitted') RETURNING id)
    INSERT INTO public.admissions (patient_id, hospital_id, status) SELECT p.id, h.id, 'admitted' FROM p, h;
    INSERT INTO public.solidarity_services (title, category, description, contact_phone, submitter_email, status, edit_token_hash, accepted_terms_at, expires_at)
    VALUES ('Servicio ficticio', 'Legal y notarial', 'Descripción ficticia', '000', 'x@example.org', 'approved', 'x', now(), now() + interval '1 day');`);
  psql("maestro", "encuentramevzla", readFileSync(LIMITS_SQL, "utf8"), "-v", "paso=aplicar");
  return Number(docker("port", CONTAINER, "5432").split("\n")[0].split(":").at(-1));
}

// Secrets Manager local: cuenta cuántas veces lee cada copia el secreto.
async function startSecrets(dbPort) {
  const reads = [];
  const port = await listen(
    createHttpServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        const { SecretId } = JSON.parse(raw);
        reads.push(SecretId);
        const [role, override] = SecretId.split("@");
        const secret = { host: "localhost", port: Number(override ?? dbPort), dbname: "encuentramevzla", username: `evzla_${role}`, password: "x" };
        res.setHeader("content-type", "application/x-amz-json-1.1");
        res.end(JSON.stringify({ SecretString: JSON.stringify(secret) }));
      });
    }),
  );
  return { port, reads };
}

async function startCopy(secretsPort, dbPortOverride) {
  const suffix = dbPortOverride ? `@${dbPortOverride}` : "";
  const child = fork(path("./copy.mjs"), [], {
    cwd: APP,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    // Entorno cerrado: nada del entorno del equipo ni de archivos .env apunta a una base real.
    env: {
      PATH: process.env.PATH, NODE_ENV: "production", BUNDLE_HANDLER: join(APP, "index.mjs"),
      AWS_REGION: "sa-east-1", AWS_ACCESS_KEY_ID: "x", AWS_SECRET_ACCESS_KEY: "x",
      AWS_ENDPOINT_URL: "http://127.0.0.1:1", AWS_MAX_ATTEMPTS: "1",
      AWS_ENDPOINT_URL_SECRETS_MANAGER: `http://127.0.0.1:${secretsPort}`,
      CACHE_BUCKET_NAME: "x", CACHE_BUCKET_REGION: "sa-east-1", CACHE_DYNAMO_TABLE: "x",
      REVALIDATION_QUEUE_URL: "http://127.0.0.1:1/x", REVALIDATION_QUEUE_REGION: "sa-east-1",
      DATABASE_URL: "", DATABASE_URL_PUBLIC: "", DATABASE_URL_ADMIN: "", EVZLA_APP_SECRET: "",
      EVZLA_DB_SECRET_PUBLIC: `public${suffix}`, EVZLA_DB_SECRET_ADMIN: `admin${suffix}`,
      TURNSTILE_SECRET_KEY: "x", RATE_LIMIT_IP_SALT: "x", ORIGIN_VERIFY_SECRET: ORIGIN_SECRET,
      NODE_EXTRA_CA_CERTS: join(tmp, "cert.pem"),
    },
  });
  copies.add(child);
  const copy = { child, log: "" };
  child.stdout.on("data", (chunk) => (copy.log += chunk));
  child.stderr.on("data", (chunk) => (copy.log += chunk));
  await new Promise((resolve, reject) => {
    child.once("message", resolve);
    child.once("exit", () => reject(new Error(`la copia no arrancó: ${copy.log}`)));
  });
  let next = 0;
  copy.send = (event) =>
    new Promise((resolve, reject) => {
      const id = (next += 1);
      const timer = setTimeout(() => reject(new Error(`pedido colgado: ${copy.log}`)), 20_000);
      child.on("message", function onMessage(message) {
        if (message.id !== id) return;
        clearTimeout(timer);
        child.off("message", onMessage);
        resolve(message);
      });
      child.send({ id, event });
    });
  copy.freeze = () => child.kill("SIGSTOP");
  return copy;
}

function lambdaEvent(method, rawPath, headers = {}, body) {
  return {
    version: "2.0", rawPath, rawQueryString: "", cookies: [],
    headers: {
      host: HOST, "x-forwarded-host": HOST, origin: `https://${HOST}`, "x-forwarded-for": "192.0.2.1",
      "x-origin-verify": ORIGIN_SECRET, ...headers,
    },
    requestContext: { http: { method, path: rawPath, sourceIp: "192.0.2.1" } },
    ...(body ? { body: body.toString("base64"), isBase64Encoded: true } : {}),
  };
}

const manifest = JSON.parse(readFileSync(join(APP, ".next/server/server-reference-manifest.json"), "utf8"));
const actionId = (name) => Object.entries(manifest.node).find(([, entry]) => entry.exportedName === name)[0];

async function searchEvent(term = PATIENT) {
  const form = new FormData();
  form.set("_1_name", term);
  form.set("_1_cf-turnstile-response", "x");
  form.set("0", JSON.stringify([{ status: "idle" }, "$K1"]));
  const encoded = new Response(form);
  return lambdaEvent(
    "POST", "/",
    { "next-action": actionId("searchAction"), accept: "text/x-component", "content-type": encoded.headers.get("content-type") },
    Buffer.from(await encoded.arrayBuffer()),
  );
}
const servicesAction = () =>
  lambdaEvent("POST", "/", {
    "next-action": actionId("listPublishedServicesAction"), accept: "text/x-component", "content-type": "text/plain;charset=UTF-8",
  }, Buffer.from("[]"));
const servicesPage = () => lambdaEvent("GET", "/servicios");
const editPage = () => lambdaEvent("GET", "/servicios/editar/token-ficticio");

const kindOf = ({ body }) => /"kind":"([a-z-]+)"/.exec(body)?.[1] ?? `sin resultado: ${body.slice(0, 200)}`;

let dbPort;
const clientOptions = (user) => ({
  host: "localhost", port: dbPort, database: "encuentramevzla", username: user, password: "x",
  max: 1, prepare: false, connect_timeout: 3, onnotice: () => {},
  ssl: { ca: readFileSync(join(tmp, "cert.pem")), servername: "localhost" },

});

async function hold(user, count) {
  const held = Array.from({ length: count }, () => postgres(clientOptions(user)));
  await Promise.all(held.map((sql) => sql`select 1`));
  return () => Promise.all(held.map((sql) => sql.end({ timeout: 1 })));
}

function measureConnectCost() {
  const driver = realpathSync(path("../../node_modules/postgres"));
  return docker("run", "--rm", "--network", `container:${CONTAINER}`, `--cpus=${LAMBDA_CPUS}`,
    "-v", `${tmp}:/certs:ro`, "-v", `${driver}:/postgres:ro`, "-v", `${path("./connect-cost.mjs")}:/app/connect-cost.mjs:ro`,
    "node:24", "node", "/app/connect-cost.mjs");
}

async function main() {
  dbPort = await startPostgres();
  const root = postgres(clientOptions("postgres"));
  const openConnections = async () => {
    const [row] = await root`select count(*)::int as n from pg_stat_activity where usename like 'evzla\\_%'`;
    return row.n;
  };
  // El proceso de Postgres tarda unos ms en salir después de que el cliente cierra.
  const settledConnections = async () => {
    let n = await openConnections();
    for (let i = 0; i < 20 && n > 0; i += 1) {
      await wait(25);
      n = await openConnections();
    }
    return n;
  };
  const secrets = await startSecrets(dbPort);

  console.log(`\n# ${COPIES} copias buscan a la vez con el límite en ${PUBLIC_LIMIT}`);
  const fleet = await Promise.all(Array.from({ length: COPIES }, () => startCopy(secrets.port)));
  const burst = await Promise.all(fleet.map(async (copy) => {
    const response = await copy.send(await searchEvent());
    copy.freeze();
    return response;
  }));
  const kinds = burst.map(kindOf);
  check("ninguna dice que la persona no está", kinds.every((k) => k === "matches" || k === "unavailable"),
    `${kinds.filter((k) => k === "matches").length} encontraron, ${kinds.filter((k) => k === "unavailable").length} sin cupo`);
  check("las copias congeladas que ya respondieron no retienen conexiones", (await settledConnections()) === 0,
    `${await openConnections()} abiertas`);
  const fresh = await startCopy(secrets.port);
  const entered = await fresh.send(await searchEvent());
  check(`con ${COPIES} copias congeladas, una búsqueda nueva entra`, kindOf(entered) === "matches", `${kindOf(entered)}, ${entered.ms.toFixed(0)} ms`);

  console.log("\n# Después de responder, bien o con error");
  check("búsqueda correcta: 0 conexiones", (await settledConnections()) === 0);
  secrets.reads.length = 0;
  const page = await fresh.send(servicesPage());
  check("/servicios muestra el servicio", page.status === 200 && page.body.includes("Servicio ficticio"));
  check("la misma copia vuelve a conectar sin releer el secreto", secrets.reads.length === 0);
  check("/servicios: 0 conexiones", (await settledConnections()) === 0);
  const edit = await fresh.send(editPage());
  check("enlace de edición desconocido responde", edit.body.includes("Enlace no válido"), `estado ${edit.status}`);
  check("enlace de edición: 0 conexiones", (await settledConnections()) === 0);
  await root.unsafe(`REVOKE EXECUTE ON FUNCTION public.search_patient(text, text) FROM evzla_public;
    REVOKE SELECT ON ALL TABLES IN SCHEMA public FROM evzla_admin`);
  const denied = await fresh.send(await searchEvent());
  check("la consulta falla ya conectada: no dice que no está", kindOf(denied) === "unavailable", kindOf(denied));
  check("búsqueda con error: 0 conexiones", (await settledConnections()) === 0);
  const broken = await fresh.send(editPage());
  // El estado es 200 porque el esqueleto ya salió (loading.tsx); el navegador pinta app/error.tsx.
  check("la página que falla no dice «enlace no válido»", broken.body.includes("digest") && !broken.body.includes("Enlace no válido"), `estado ${broken.status}`);
  check("página con error: 0 conexiones", (await settledConnections()) === 0);
  check("el log dice qué falló, sin la consulta ni sus parámetros",
    fresh.log.includes("42501") && !fresh.log.includes("Failed query") && !fresh.log.includes("params:"));
  await root.unsafe(`GRANT EXECUTE ON FUNCTION public.search_patient(text, text) TO evzla_public;
    GRANT SELECT ON ALL TABLES IN SCHEMA public TO evzla_admin`);

  console.log("\n# Sin cupo");
  fresh.log = "";
  const releaseAll = await hold("evzla_public", PUBLIC_LIMIT);
  const full = await fresh.send(await searchEvent());
  check("el buscador no dice que la persona no está", kindOf(full) === "unavailable", `${kindOf(full)}, ${full.ms.toFixed(0)} ms`);
  const fullPage = await fresh.send(servicesPage());
  check("/servicios avisa y no muestra una lista vacía",
    fullPage.body.includes("No pudimos cargar los servicios") && !fullPage.body.includes("Aún no hay servicios"), `estado ${fullPage.status}`);
  const fullTab = await fresh.send(servicesAction());
  check("la pestaña Servicios recibe un error, no una lista vacía", fullTab.status === 500, `estado ${fullTab.status}`);
  check("el log dice 53300 y no trae el nombre buscado", fresh.log.includes("53300") && !fresh.log.includes(PATIENT));
  check("tras los rechazos la copia no abrió nada de más", (await openConnections()) === PUBLIC_LIMIT, `${await openConnections()}`);
  const pendingSearch = fresh.send(await searchEvent());
  await wait(100);
  await releaseAll();
  check("si se libera un cupo durante los reintentos, la búsqueda entra", kindOf(await pendingSearch) === "matches");

  console.log("\n# La base no contesta");
  const blackHole = await listen(createTcpServer(() => {}));
  const stuck = await startCopy(secrets.port, blackHole);
  const timedOut = await stuck.send(await searchEvent());
  check("responde en menos de 4,5 s con el aviso", kindOf(timedOut) === "unavailable" && timedOut.ms < 4500, `${kindOf(timedOut)}, ${timedOut.ms.toFixed(0)} ms`);

  console.log("\n# Cuánto suma abrir la conexión en cada búsqueda (TLS, SCRAM y cierre)");
  console.log(measureConnectCost());
  await root.end();
}

try {
  await main();
} catch (error) {
  failures += 1;
  console.error(error);
} finally {
  for (const child of copies) child.kill("SIGKILL");
  for (const server of servers) {
    server.closeAllConnections?.();
    server.close();
  }
  spawnSync("docker", ["rm", "-f", CONTAINER]);
  rmSync(tmp, { recursive: true, force: true });
}
console.log(failures === 0 ? "\nTODO PASA" : `\n${failures} fallas`);
process.exit(failures === 0 ? 0 : 1);
