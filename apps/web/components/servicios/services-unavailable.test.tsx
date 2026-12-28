import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ServicesUnavailable } from "./services-unavailable";

it("ofrece reintentar solo a quien puede volver a pedir los datos", () => {
  expect(renderToStaticMarkup(<ServicesUnavailable onRetry={() => undefined} />)).toContain("Intentar de nuevo");
  expect(renderToStaticMarkup(<ServicesUnavailable />)).not.toContain("<button");
});
