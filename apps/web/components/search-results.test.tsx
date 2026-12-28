import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { SearchResults } from "./search-results";

it("sin base disponible no dice que la persona no está registrada", () => {
  const html = renderToStaticMarkup(<SearchResults result={{ kind: "unavailable" }} />);
  expect(html).not.toContain("Todavía no encontramos");
  expect(html).not.toContain("no tenemos coincidencias");
  expect(html).toContain("No pudimos hacer la búsqueda");
  expect(html).toContain("no significa que tu familiar no esté registrado");
  expect(html).toContain("tel:+582125714380");
});

it("una búsqueda sin coincidencias conserva su mensaje", () => {
  const html = renderToStaticMarkup(<SearchResults result={{ kind: "no-results" }} />);
  expect(html).toContain("Todavía no encontramos esa información");
});
