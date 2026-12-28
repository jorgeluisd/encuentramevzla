import { inspect } from "node:util";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DatabaseQueryError, DatabaseUnavailableError } from "./database-unavailable-error";
import { guardDb } from "./guard-db";

const PII = "persona-ficticia";

function pgError(code: string): Error {
  return Object.assign(new Error(`Key (name)=(${PII})`), { name: "PostgresError", code, detail: PII });
}

class Adapter {
  constructor(private readonly error: unknown) {}
  async read(value: string): Promise<string> {
    if (this.error) throw this.error;
    return `leído ${value}`;
  }
}

const failWith = (error: unknown) => guardDb(new Adapter(error)).read("x").catch((e: unknown) => e);

describe("guardDb", () => {
  let log: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  it("deja pasar los resultados", async () => {
    expect(await guardDb(new Adapter(null)).read("x")).toBe("leído x");
  });

  it.each(["53300", "57P01", "08006", "CONNECT_TIMEOUT", "CONNECTION_CLOSED", "ECONNREFUSED"])(
    "%s es falta de disponibilidad",
    async (code) => {
      const error = await failWith(new DrizzleQueryError("select $1", [PII], pgError(code)));
      expect(error).toBeInstanceOf(DatabaseUnavailableError);
      expect(inspect(log.mock.calls)).toContain(code);
    },
  );

  it("otro error de consulta no se confunde con falta de disponibilidad", async () => {
    const error = await failWith(new DrizzleQueryError("insert $1", [PII], pgError("23505")));
    expect(error).toBeInstanceOf(DatabaseQueryError);
    expect(error).not.toBeInstanceOf(DatabaseUnavailableError);
  });

  it.each([
    ["de Drizzle", new DrizzleQueryError("select $1", [PII], pgError("22001"))],
    ["de Postgres sin envolver", pgError("23505")],
    ["de conexión sin envolver", Object.assign(new Error(PII), { code: "CONNECT_TIMEOUT" })],
  ])("un error %s no lleva datos ni al log ni al que llama", async (_name, original) => {
    const error = await failWith(original);
    expect(inspect(error, { depth: 9, showHidden: true })).not.toContain(PII);
    expect(inspect(log.mock.calls, { depth: 9 })).not.toContain(PII);
  });

  it("los errores de dominio pasan intactos y sin log", async () => {
    const domain = new RangeError("regla de negocio");
    expect(await failWith(domain)).toBe(domain);
    expect(log).not.toHaveBeenCalled();
  });
});
