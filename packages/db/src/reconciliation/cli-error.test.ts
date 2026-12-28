import { DuplicateSourceError, MissingColumnsError } from "@evzla/core";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { describe, expect, it } from "vitest";
import { describeCliError } from "./cli-error";

const NAME = "Ficticia Pérez";
const DOC = "V-99999999";

function postgresError(fields: Record<string, unknown>): Error {
  const error = new Error(`invalid input syntax for type integer: "${DOC}"`);
  error.name = "PostgresError";
  return Object.assign(error, fields);
}

describe("describeCliError", () => {
  it("omits query and params of a Drizzle error, keeping code and schema names", () => {
    const cause = postgresError({
      code: "23505",
      detail: `Key (document_number)=(${DOC}) already exists.`,
      schema_name: "public",
      table_name: "patients",
      column_name: "document_number",
      constraint_name: "patients_document_uq",
    });
    const text = describeCliError(new DrizzleQueryError("insert into patients values ($1, $2)", [NAME, DOC], cause));

    expect(text).toContain("23505");
    expect(text).toContain("tabla=public.patients");
    expect(text).toContain("columna=document_number");
    expect(text).toContain("restricción=patients_document_uq");
    expect(text).not.toContain(NAME);
    expect(text).not.toContain(DOC);
    expect(text).not.toContain("insert into");
  });

  it("omits the message of a plain Postgres error", () => {
    const text = describeCliError(postgresError({ code: "22P02" }));
    expect(text).toContain("PostgresError:22P02");
    expect(text).not.toContain(DOC);
  });

  it("omits the message of unexpected errors and of thrown values", () => {
    expect(describeCliError(new TypeError(NAME))).not.toContain(NAME);
    expect(describeCliError(NAME)).not.toContain(NAME);
    expect(describeCliError({ code: NAME })).not.toContain(NAME);
  });

  it("ignores a code that does not look like a code", () => {
    expect(describeCliError(Object.assign(new Error("x"), { code: NAME }))).not.toContain(NAME);
  });

  it("keeps the message of the errors written for the operator", () => {
    const duplicate = new DuplicateSourceError("a".repeat(64), "run-1");
    const missing = new MissingColumnsError("Centro ficticio", ["CÉDULA"]);
    expect(describeCliError(duplicate)).toBe(duplicate.message);
    expect(describeCliError(missing)).toBe(missing.message);
  });
});
