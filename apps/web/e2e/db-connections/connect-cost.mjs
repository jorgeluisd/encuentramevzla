// Corre dentro de un contenedor Linux en la red del Postgres de prueba: Docker en Mac deforma los tiempos.
import { readFileSync } from "node:fs";
import net from "node:net";
import postgres from "/postgres/src/index.js";

const ROUNDS = 80;
const tls = { ca: readFileSync("/certs/cert.pem"), servername: "localhost" };
const client = (extra) =>
  postgres({ host: "localhost", port: 5432, database: "encuentramevzla", username: "evzla_public", password: "x",
    max: 1, prepare: false, ssl: tls, ...extra });
const search = (sql) => sql.unsafe("select result from public.search_patient($1, $2)", ["persona ficticia", null]);
// Igual que openSocket() en packages/db/src/client.ts.
const noDelay = { socket: ({ host, port }) => net.connect({ host: host[0], port: port[0], noDelay: true }) };

const times = { "reusando la conexión": [], "abriendo y cerrando": [], "abriendo y cerrando, sin noDelay": [] };
async function timed(label, run) {
  const start = performance.now();
  await run();
  times[label].push(performance.now() - start);
}
const openSearchClose = (extra) => async () => {
  const sql = client(extra);
  await search(sql);
  await sql.end({ timeout: 1 });
};

const warm = client(noDelay);
await search(warm);
for (let i = 0; i < ROUNDS; i += 1) {
  await timed("reusando la conexión", () => search(warm));
  await timed("abriendo y cerrando", openSearchClose(noDelay));
  await timed("abriendo y cerrando, sin noDelay", openSearchClose({}));
}
await warm.end();
for (const [label, values] of Object.entries(times)) {
  values.sort((a, b) => a - b);
  console.log(`  ${label}: mediana ${values[ROUNDS / 2].toFixed(1)} ms, p95 ${values[Math.floor(ROUNDS * 0.95)].toFixed(1)} ms`);
}
