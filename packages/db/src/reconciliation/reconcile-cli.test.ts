import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const CLI = fileURLToPath(new URL("../../scripts/reconciliation/reconcile.ts", import.meta.url));
const TSX = createRequire(import.meta.url).resolve("tsx/cli");
const RUN_ID = "00000000-0000-4000-8000-000000000000";

function run(databaseUrl: string, args: string[]): { status: number | null; output: string } {
  const result = spawnSync(process.execPath, [TSX, CLI, ...args], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: databaseUrl },
    encoding: "utf8",
    timeout: 20_000,
  });
  return { status: result.status, output: result.stdout + result.stderr };
}

describe("reconcile CLI failures", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "reconcile-cli-"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("does not print the password of a malformed DATABASE_URL", () => {
    const { status, output } = run("postgres://user:clave-ficticia@127.0.0.1:puerto/x", ["report", "--run-id", RUN_ID]);
    expect(status).toBe(1);
    expect(output).toContain("💥");
    expect(output).not.toContain("clave-ficticia");
  }, 30_000);

  it("does not print the content of a malformed --center-map", () => {
    const map = join(dir, "map.json");
    writeFileSync(map, "Ficticia Pérez");
    const { status, output } = run("postgres://u:p@127.0.0.1:1/x", ["report", "--run-id", RUN_ID, "--center-map", map]);
    expect(status).toBe(1);
    expect(output).toContain("SyntaxError");
    expect(output).not.toContain("Ficticia");
  }, 30_000);

  it("reports a refused connection by its code", () => {
    const { status, output } = run("postgres://u:p@127.0.0.1:1/x", ["report", "--run-id", RUN_ID]);
    expect(status).toBe(1);
    expect(output).toContain("ECONNREFUSED");
  }, 30_000);
});
