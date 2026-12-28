import { describe, expect, it, vi } from "vitest";
import net from "node:net";
import type postgres from "postgres";
import { cachedTargets, createLazySql, openSocket, POOL, resolveConnection, type ConnectionTarget } from "./client";

// Valor ficticio armado en runtime (no es una credencial).
const FAKE_PW = ["fake", "value", "for", "tests"].join("-");

const secretJson = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    host: "db.internal",
    port: 5432,
    dbname: "encuentramevzla",
    username: "evzla_admin",
    password: FAKE_PW,
    ...over,
  });

function recordingFetcher(values: Record<string, string>) {
  const calls: string[] = [];
  const fetchSecret = async (id: string): Promise<string> => {
    calls.push(id);
    const v = values[id];
    if (v === undefined) throw new Error("not found");
    return v;
  };
  return { calls, fetchSecret };
}

describe("resolveConnection", () => {
  it("lee las credenciales del secreto del rol con TLS verify-full (CA del runtime vía NODE_EXTRA_CA_CERTS)", async () => {
    const { fetchSecret, calls } = recordingFetcher({ "evzla/db/admin": secretJson() });
    const target = await resolveConnection(
      "admin",
      { EVZLA_DB_SECRET_ADMIN: "evzla/db/admin", DATABASE_URL: "postgres://localhost/ignored" },
      fetchSecret,
    );
    expect(calls).toEqual(["evzla/db/admin"]);
    expect(target).toEqual({
      kind: "options",
      options: {
        host: "db.internal",
        port: 5432,
        database: "encuentramevzla",
        username: "evzla_admin",
        password: FAKE_PW,
        ssl: { rejectUnauthorized: true, servername: "db.internal" },
      },
    });
  });

  it("cada rol usa su propio secreto (public no hereda el de admin)", async () => {
    const { fetchSecret, calls } = recordingFetcher({
      "evzla/db/public": secretJson({ username: "evzla_public" }),
    });
    const target = await resolveConnection(
      "public",
      { EVZLA_DB_SECRET_ADMIN: "evzla/db/admin", EVZLA_DB_SECRET_PUBLIC: "evzla/db/public" },
      fetchSecret,
    );
    expect(calls).toEqual(["evzla/db/public"]);
    expect(target.kind === "options" && target.options.username).toBe("evzla_public");
  });

  it("el rol job usa EVZLA_DB_SECRET_JOB", async () => {
    const { fetchSecret, calls } = recordingFetcher({ "evzla/db/job": secretJson() });
    await resolveConnection("job", { EVZLA_DB_SECRET_JOB: "evzla/db/job" }, fetchSecret);
    expect(calls).toEqual(["evzla/db/job"]);
  });

  it("sin secreto del rol usa DATABASE_URL (dev local) sin tocar Secrets Manager", async () => {
    const { fetchSecret, calls } = recordingFetcher({});
    const target = await resolveConnection(
      "public",
      { EVZLA_DB_SECRET_ADMIN: "evzla/db/admin", DATABASE_URL: "postgres://localhost/db" },
      fetchSecret,
    );
    expect(calls).toEqual([]);
    expect(target).toEqual({ kind: "url", url: "postgres://localhost/db" });
  });

  it("DATABASE_URL_<ROL> tiene prioridad sobre DATABASE_URL en dev", async () => {
    const { fetchSecret } = recordingFetcher({});
    const target = await resolveConnection(
      "public",
      { DATABASE_URL: "postgres://localhost/admin", DATABASE_URL_PUBLIC: "postgres://localhost/public" },
      fetchSecret,
    );
    expect(target).toEqual({ kind: "url", url: "postgres://localhost/public" });
  });

  it("falla con un mensaje sin credenciales si no hay ninguna configuración", async () => {
    const { fetchSecret } = recordingFetcher({});
    await expect(resolveConnection("admin", {}, fetchSecret)).rejects.toThrow(
      /EVZLA_DB_SECRET_ADMIN.*DATABASE_URL/,
    );
  });

  it("rechaza un secreto incompleto sin incluir su contenido en el error", async () => {
    const { fetchSecret } = recordingFetcher({
      "evzla/db/admin": JSON.stringify({ host: "h", password: FAKE_PW }),
    });
    const error = await resolveConnection(
      "admin",
      { EVZLA_DB_SECRET_ADMIN: "evzla/db/admin" },
      fetchSecret,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain(FAKE_PW);
  });
});

// Fake mínimo de postgres.Sql: lo que Drizzle usa del cliente (options, unsafe, begin).
function fakeSql(log: string[]) {
  return {
    options: { parsers: {} as Record<string, unknown>, serializers: {} as Record<string, unknown> },
    unsafe(query: string, params?: unknown[]) {
      log.push(`unsafe:${query}:${JSON.stringify(params ?? [])}`);
      return Object.assign(Promise.resolve([{ ok: 1 }]), {
        values: async () => {
          log.push("values");
          return [[1]];
        },
      });
    },
    async begin(fn: (tx: unknown) => Promise<unknown>) {
      log.push("begin");
      return fn("tx");
    },
  } as unknown as postgres.Sql;
}

describe("createLazySql", () => {
  it("no conecta hasta la primera query y crea el cliente una sola vez", async () => {
    const log: string[] = [];
    let created = 0;
    const lazy = createLazySql(async () => {
      created += 1;
      return fakeSql(log);
    });
    expect(created).toBe(0);
    await lazy.unsafe("select 1", []);
    await lazy.unsafe("select 2", [1]);
    expect(created).toBe(1);
    expect(log).toEqual(["unsafe:select 1:[]", "unsafe:select 2:[1]"]);
  });

  it("delega values() y begin() al cliente real", async () => {
    const log: string[] = [];
    const lazy = createLazySql(async () => fakeSql(log));
    expect(await lazy.unsafe("select 1", []).values()).toEqual([[1]]);
    expect(await lazy.begin(async (tx) => tx)).toBe("tx");
    expect(log).toEqual(["unsafe:select 1:[]", "values", "begin"]);
  });

  it("copia al cliente real los parsers/serializers que registra Drizzle", async () => {
    const real = fakeSql([]);
    const lazy = createLazySql(async () => real);
    const parser = (v: unknown) => v;
    lazy.options.parsers["1184"] = parser;
    lazy.options.serializers["114"] = parser;
    await lazy.unsafe("select 1", []);
    expect(real.options.parsers["1184"]).toBe(parser);
    expect(real.options.serializers["114"]).toBe(parser);
  });

  it("si crear el cliente falla, el siguiente intento vuelve a probar", async () => {
    let attempt = 0;
    const lazy = createLazySql(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error("secrets down");
      return fakeSql([]);
    });
    await expect(lazy.unsafe("select 1", [])).rejects.toThrow("secrets down");
    await expect(lazy.unsafe("select 1", [])).resolves.toEqual([{ ok: 1 }]);
    expect(attempt).toBe(2);
  });
});

const capacityError = () => Object.assign(new Error("too many connections for role"), { code: "53300" });

// Cliente que rechaza por cupo las primeras `rejections` veces.
function cappedSql(rejections: number, code = "53300") {
  const state = { attempts: 0, ended: 0 };
  const attempt = () => {
    state.attempts += 1;
    if (state.attempts <= rejections) throw Object.assign(capacityError(), { code });
  };
  const sql = {
    options: { parsers: {}, serializers: {} },
    unsafe() {
      const run = async () => {
        attempt();
        return [{ ok: 1 }];
      };
      return {
        then: (ok: (v: unknown) => unknown, ko: (e: unknown) => unknown) => run().then(ok, ko),
        values: async () => {
          attempt();
          return [[1]];
        },
      };
    },
    async begin(fn: (tx: unknown) => Promise<unknown>) {
      attempt();
      return fn("tx");
    },
    async end() {
      state.ended += 1;
    },
  } as unknown as postgres.Sql;
  return { sql, state };
}

function recordingSleep() {
  const waits: number[] = [];
  return { waits, sleep: async (ms: number) => void waits.push(ms) };
}

describe("createLazySql: rechazo por cupo (53300)", () => {
  it.each([
    ["unsafe", (l: postgres.Sql) => l.unsafe("select 1", [])],
    ["values", (l: postgres.Sql) => l.unsafe("select 1", []).values()],
    ["begin", (l: postgres.Sql) => l.begin(async (tx) => tx)],
  ])("%s reintenta dos veces y entra al tercer intento", async (_name, run) => {
    const { sql, state } = cappedSql(2);
    const { sleep, waits } = recordingSleep();
    await expect(run(createLazySql(async () => sql, sleep))).resolves.toBeDefined();
    expect(state.attempts).toBe(3);
    expect(waits).toHaveLength(2);
    expect(waits.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(600);
  });

  it("tras el segundo reintento devuelve el error original", async () => {
    const { sql, state } = cappedSql(99);
    const lazy = createLazySql(async () => sql, recordingSleep().sleep);
    await expect(lazy.unsafe("select 1", [])).rejects.toMatchObject({ code: "53300" });
    expect(state.attempts).toBe(3);
  });

  it.each(["CONNECT_TIMEOUT", "CONNECTION_CLOSED", "42501"])("no reintenta %s", async (code) => {
    const { sql, state } = cappedSql(99, code);
    const lazy = createLazySql(async () => sql, recordingSleep().sleep);
    await expect(lazy.unsafe("select 1", [])).rejects.toMatchObject({ code });
    expect(state.attempts).toBe(1);
  });

  it("no repite una transacción cuyo cuerpo ya empezó", async () => {
    const { sql } = cappedSql(0);
    let bodies = 0;
    const lazy = createLazySql(async () => sql, recordingSleep().sleep);
    await expect(
      lazy.begin(async () => {
        bodies += 1;
        throw capacityError();
      }),
    ).rejects.toMatchObject({ code: "53300" });
    expect(bodies).toBe(1);
  });

  it("si el pedido cerró durante la pausa, no abre otra conexión", async () => {
    const { sql, state } = cappedSql(99);
    const lazy: postgres.Sql = createLazySql(async () => sql, async () => lazy.end());
    await expect(lazy.unsafe("select 1", [])).rejects.toMatchObject({ code: "53300" });
    expect(state.attempts).toBe(1);
  });
});

describe("createLazySql: cierre", () => {
  it("cierra el cliente y la siguiente query crea otro", async () => {
    const created: ReturnType<typeof cappedSql>[] = [];
    const lazy = createLazySql(async () => {
      const c = cappedSql(0);
      created.push(c);
      return c.sql;
    });
    await lazy.unsafe("select 1", []);
    await lazy.end();
    await lazy.end();
    expect(created[0]?.state.ended).toBe(1);
    await lazy.unsafe("select 1", []);
    expect(created).toHaveLength(2);
    expect(created[1]?.state.ended).toBe(0);
  });

  it("sin haber conectado no crea nada", async () => {
    let created = 0;
    const lazy = createLazySql(async () => {
      created += 1;
      return cappedSql(0).sql;
    });
    await lazy.end();
    expect(created).toBe(0);
  });

  it("no falla si el cliente nunca llegó a crearse", async () => {
    const lazy = createLazySql(async () => {
      throw new Error("secrets down");
    });
    const query = lazy.unsafe("select 1", []).then(
      () => "ok",
      () => "error",
    );
    await expect(lazy.end()).resolves.toBeUndefined();
    expect(await query).toBe("error");
  });
});

describe("cachedTargets", () => {
  const target: ConnectionTarget = { kind: "url", url: "postgres://localhost/db" };

  it("resuelve las credenciales de cada rol una sola vez", async () => {
    const calls: string[] = [];
    const get = cachedTargets(async (role) => {
      calls.push(role);
      return target;
    });
    await get("public");
    await get("public");
    await get("admin");
    expect(calls).toEqual(["public", "admin"]);
  });

  it("un fallo no queda guardado", async () => {
    let attempt = 0;
    const get = cachedTargets(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error("secrets down");
      return target;
    });
    await expect(get("public")).rejects.toThrow("secrets down");
    await expect(get("public")).resolves.toEqual(target);
  });
});

it("cada pool abre como máximo 1 conexión y espera 3 s para conectar", () => {
  expect(POOL).toMatchObject({ max: 1, connect_timeout: 3 });
});

// Sin noDelay, cada conexión espera ~40 ms por Nagle + ACK diferido. Se devuelve el socket aún
// conectando para que postgres.js registre sus eventos y su connect_timeout cubra también el TCP.
it("abre el socket con noDelay y lo entrega sin esperar a que conecte", () => {
  const socket = new net.Socket();
  const connect = vi.spyOn(net, "connect").mockReturnValue(socket);
  expect(openSocket({ host: ["db.internal"], port: [5432] })).toBe(socket);
  expect(connect).toHaveBeenCalledWith({ host: "db.internal", port: 5432, noDelay: true });
  connect.mockRestore();
});
