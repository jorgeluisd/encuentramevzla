import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";

const execute = vi.hoisted(() => vi.fn());
vi.mock("@/lib/composition", () => ({ listPublishedServicesUseCase: () => ({ execute }) }));
vi.mock("@/components/servicios/publish-service-modal", () => ({ PublishServiceModal: () => null }));
vi.mock("@/components/servicios/report-service-button", () => ({ ReportServiceButton: () => null }));

import ServiciosPage from "./page";

beforeEach(() => {
  execute.mockReset();
});

it("sin base disponible avisa y no muestra una lista vacía", async () => {
  execute.mockRejectedValue(new Error("db down"));
  const html = renderToStaticMarkup(await ServiciosPage());
  expect(html).not.toContain("Aún no hay servicios publicados");
  expect(html).toContain("No pudimos cargar los servicios");
});

it("con la base disponible y sin publicaciones conserva el mensaje de lista vacía", async () => {
  execute.mockResolvedValue([]);
  const html = renderToStaticMarkup(await ServiciosPage());
  expect(html).toContain("Aún no hay servicios publicados");
  expect(html).not.toContain("No pudimos cargar");
});
