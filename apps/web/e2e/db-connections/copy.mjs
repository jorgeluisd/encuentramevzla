// Una "copia" de Lambda: carga el bundle real de OpenNext y atiende un pedido a la vez por IPC.
// Turnstile se simula aprobado; el resto (Next, after(), postgres.js, TLS) es el código de producción.
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) =>
  String(input?.url ?? input).startsWith("https://challenges.cloudflare.com/")
    ? Promise.resolve(Response.json({ success: true }))
    : realFetch(input, init);

const { handler } = await import(process.env.BUNDLE_HANDLER);

process.on("message", async ({ id, event }) => {
  const start = performance.now();
  try {
    const res = await handler(event, {});
    const body = res.isBase64Encoded ? Buffer.from(res.body, "base64").toString("utf8") : res.body;
    process.send({ id, status: res.statusCode, body, ms: performance.now() - start });
  } catch (error) {
    process.send({ id, status: 0, body: String(error), ms: performance.now() - start });
  }
});
process.send({ ready: true });
