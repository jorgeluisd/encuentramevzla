import { inspect } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { drizzle } from "drizzle-orm/postgres-js";
import type postgres from "postgres";
import { DatabaseUnavailableError } from "../database-unavailable-error";
import { DrizzleTeamMemberRepository } from "./drizzle-team-member-repository";

afterEach(() => vi.restoreAllMocks());

// El error de Drizzle lleva el correo en `params`: ni el log ni el error que sube pueden tenerlo.
it("sin cupo lanza DatabaseUnavailableError sin el correo", async () => {
  const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const reject = () => Promise.reject(Object.assign(new Error("too many"), { code: "53300" }));
  const client = {
    options: { parsers: {}, serializers: {} },
    unsafe: () => ({ values: reject }),
  } as unknown as postgres.Sql;
  const repo = new DrizzleTeamMemberRepository(
    drizzle(client) as unknown as ConstructorParameters<typeof DrizzleTeamMemberRepository>[0],
  );
  const error = await repo.findByEmail("persona@example.org").catch((e: unknown) => e);
  expect(error).toBeInstanceOf(DatabaseUnavailableError);
  expect(inspect(error, { depth: 9 })).not.toContain("persona@");
  expect(inspect(spy.mock.calls)).not.toContain("persona@");
  expect(inspect(spy.mock.calls)).toContain("53300");
});
