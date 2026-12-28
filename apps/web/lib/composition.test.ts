import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

// Un adaptador sin guardDb deja llegar al log los parámetros de la consulta.
it("todo adaptador de base se crea dentro de guardDb", () => {
  const source = readFileSync(new URL("./composition.ts", import.meta.url), "utf8");
  const uses = source.match(/requestDb\("/g) ?? [];
  const guarded = source.match(/guardDb\(new Drizzle\w+\(requestDb\("\w+"\)\)\)/g) ?? [];
  expect(uses.length).toBeGreaterThan(15);
  expect(guarded).toHaveLength(uses.length);
});
