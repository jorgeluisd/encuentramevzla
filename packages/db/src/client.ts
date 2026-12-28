import net from "node:net";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import * as schema from "./schema/index";

// Solo servidor. `public` solo puede ejecutar los RPC mediados; `admin` escribe public + sensitive.
export type DbRole = "admin" | "public" | "job";

export type ConnectionTarget =
  | { kind: "url"; url: string }
  | {
      kind: "options";
      options: {
        host: string;
        port: number;
        database: string;
        username: string;
        password: string;
        ssl: { rejectUnauthorized: true; servername: string };
      };
    };

type Env = Record<string, string | undefined>;
type SecretFetcher = (secretId: string) => Promise<string>;

export async function resolveConnection(
  role: DbRole,
  env: Env,
  fetchSecret: SecretFetcher,
): Promise<ConnectionTarget> {
  const suffix = role.toUpperCase();
  const secretId = env[`EVZLA_DB_SECRET_${suffix}`];
  if (secretId) {
    return { kind: "options", options: parseDbSecret(await fetchSecret(secretId), role) };
  }
  const url = env[`DATABASE_URL_${suffix}`] ?? env.DATABASE_URL;
  if (url) return { kind: "url", url };
  throw new Error(`Falta EVZLA_DB_SECRET_${suffix} (AWS) o DATABASE_URL (dev) para el rol ${role}.`);
}

// El error nunca incluye el contenido del secreto.
function parseDbSecret(raw: string, role: DbRole) {
  let s: Record<string, unknown>;
  try {
    s = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new Error(`El secreto de base del rol ${role} no es JSON válido.`);
  }
  const port = Number(s.port ?? 5432);
  const fields = [s.host, s.dbname, s.username, s.password];
  if (fields.some((v) => typeof v !== "string" || v === "") || !Number.isInteger(port)) {
    throw new Error(`El secreto de base del rol ${role} está incompleto (host, port, dbname, username, password).`);
  }
  return {
    host: s.host as string,
    port,
    database: s.dbname as string,
    username: s.username as string,
    password: s.password as string,
    // verify-full: cadena contra el trust store de Node (incluye NODE_EXTRA_CA_CERTS de Lambda) + hostname.
    ssl: { rejectUnauthorized: true as const, servername: s.host as string },
  };
}

// Cupo del rol o de la instancia agotado: Postgres rechaza en el arranque de la conexión, antes de
// ejecutar nada, así que repetir es seguro también en escrituras.
const CAPACITY_ERROR = "53300";
const CAPACITY_RETRY_DELAYS_MS = [150, 400];

function isCapacityError(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === CAPACITY_ERROR;
}

type Sleep = (ms: number) => Promise<void>;
const defaultSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Las credenciales llegan async (Secrets Manager) pero `getDb()` es sync en todo el código:
// el cliente real se crea en la primera query. Drizzle solo usa `options`, `unsafe` y `begin`.
// Tras `end()`, la siguiente query crea un cliente nuevo.
export function createLazySql(create: () => Promise<postgres.Sql>, sleep: Sleep = defaultSleep): postgres.Sql {
  const options = { parsers: {} as Record<string, unknown>, serializers: {} as Record<string, unknown> };
  let pending: Promise<postgres.Sql> | null = null;
  let closes = 0;

  const ready = (): Promise<postgres.Sql> => {
    if (pending) return pending;
    const creating = create().then((sql) => {
      Object.assign(sql.options.parsers, options.parsers);
      Object.assign(sql.options.serializers, options.serializers);
      return sql;
    });
    pending = creating;
    creating.catch(() => {
      if (pending === creating) pending = null;
    });
    return creating;
  };

  const run = async <T>(
    query: (sql: postgres.Sql) => PromiseLike<T>,
    canRetry: () => boolean = () => true,
  ): Promise<T> => {
    const closesAtStart = closes;
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await query(await ready());
      } catch (error) {
        const delay = CAPACITY_RETRY_DELAYS_MS[attempt];
        if (delay === undefined || !isCapacityError(error) || !canRetry()) throw error;
        await sleep(delay);
        // El pedido ya cerró: reintentar dejaría una conexión abierta en una copia congelada.
        if (closes !== closesAtStart) throw error;
      }
    }
  };

  type Params = postgres.ParameterOrJSON<never>[];
  const lazy = {
    options,
    // Thenable perezoso: la query corre una sola vez, ya sea como filas o como `values()`.
    unsafe(query: string, params?: unknown[], queryOptions?: postgres.UnsafeQueryOptions) {
      return {
        then<T, R>(onFulfilled?: (rows: unknown) => T, onRejected?: (error: unknown) => R) {
          return run<unknown>((sql) => sql.unsafe(query, params as Params, queryOptions)).then(
            onFulfilled,
            onRejected,
          );
        },
        values: () => run<unknown>((sql) => sql.unsafe(query, params as Params, queryOptions).values()),
      };
    },
    begin(...args: unknown[]) {
      const body = args.pop() as (tx: postgres.TransactionSql) => unknown;
      let started = false;
      const trackedBody = (tx: postgres.TransactionSql) => {
        started = true;
        return body(tx);
      };
      return run(
        (sql) => (sql.begin as (...a: unknown[]) => Promise<unknown>)(...args, trackedBody),
        () => !started,
      );
    },
    async end(endOptions?: { timeout?: number }) {
      closes += 1;
      const closing = pending;
      pending = null;
      const sql = await closing?.catch(() => null);
      await sql?.end(endOptions);
    },
  };
  return lazy as unknown as postgres.Sql;
}

let secretsClient: SecretsManagerClient | null = null;

async function fetchSecretString(secretId: string): Promise<string> {
  secretsClient ??= new SecretsManagerClient({});
  const out = await secretsClient.send(new GetSecretValueCommand({ SecretId: secretId }));
  if (!out.SecretString) throw new Error("Secreto de base sin SecretString.");
  return out.SecretString;
}

// Lambda atiende un request a la vez por copia. El tope total lo pone Postgres por rol.
export const POOL = { max: 1, prepare: false, idle_timeout: 20, connect_timeout: 3 } as const;

// Se conecta en cada pedido, pero el secreto se lee una vez por copia.
export function cachedTargets(
  resolve: (role: DbRole) => Promise<ConnectionTarget>,
): (role: DbRole) => Promise<ConnectionTarget> {
  const targets = new Map<DbRole, ConnectionTarget>();
  return async (role) => {
    const target = targets.get(role) ?? (await resolve(role));
    targets.set(role, target);
    return target;
  };
}

const connectionTarget = cachedTargets((role) => resolveConnection(role, process.env, fetchSecretString));

// Sin noDelay, el handshake pierde ~40 ms por conexión (Nagle + ACK diferido). Se entrega el socket
// aún conectando: postgres.js le pone sus eventos y su connect_timeout cubre también el TCP.
export function openSocket({ host, port }: { host: string[]; port: number[] }): net.Socket {
  return net.connect({ host: host[0], port: port[0] as number, noDelay: true });
}

async function connect(role: DbRole): Promise<postgres.Sql> {
  const target = await connectionTarget(role);
  if (target.kind === "url") return postgres(target.url, POOL);
  // `socket` existe en postgres.js 3.4 pero no en sus tipos.
  const options = { ...target.options, ...POOL, socket: openSocket };
  return postgres(options as postgres.Options<Record<string, never>>);
}

const clients = new Map<DbRole, postgres.Sql>();
const dbs = new Map<DbRole, ReturnType<typeof drizzle<typeof schema>>>();

export function getDb(role: DbRole) {
  let db = dbs.get(role);
  if (!db) {
    const client = createLazySql(() => connect(role));
    clients.set(role, client);
    db = drizzle(client, { schema });
    dbs.set(role, db);
  }
  return db;
}

// Una copia congelada retiene su cupo: hay que cerrar antes de que Lambda la congele.
const CLOSE_TIMEOUT_S = 1;

export async function closeDbs(): Promise<void> {
  await Promise.allSettled([...clients.values()].map((client) => client.end({ timeout: CLOSE_TIMEOUT_S })));
}

export type Db = ReturnType<typeof getDb>;
export { schema };
