import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  after: vi.fn<(task: () => Promise<void>) => void>(),
  getDb: vi.fn((role: string) => `db:${role}`),
  closeDbs: vi.fn(async () => undefined),
}));

vi.mock("server-only", () => ({}));
vi.mock("next/server", () => ({ after: mocks.after }));
vi.mock("@evzla/db/client", () => ({ getDb: mocks.getDb, closeDbs: mocks.closeDbs }));

import { requestDb } from "./request-db";

const scheduled = () => mocks.after.mock.calls.map(([task]) => task);

beforeEach(() => vi.clearAllMocks());

describe("requestDb", () => {
  it("entrega el cliente del rol y no cierra antes de responder", () => {
    expect(requestDb("public")).toBe("db:public");
    expect(mocks.closeDbs).not.toHaveBeenCalled();
    return scheduled()[0]?.();
  });

  it("cierra una sola vez, cuando termina el último uso", async () => {
    requestDb("admin");
    requestDb("public");
    const [first, second] = scheduled();
    await first?.();
    expect(mocks.closeDbs).not.toHaveBeenCalled();
    await second?.();
    expect(mocks.closeDbs).toHaveBeenCalledTimes(1);
  });

  it("si no se puede programar el cierre, falla antes de entregar el cliente y no descuadra la cuenta", async () => {
    mocks.after.mockImplementationOnce(() => {
      throw new Error("outside a request scope");
    });
    expect(() => requestDb("admin")).toThrow("outside a request scope");
    expect(mocks.getDb).not.toHaveBeenCalled();
    requestDb("admin");
    await scheduled().at(-1)?.();
    expect(mocks.closeDbs).toHaveBeenCalledTimes(1);
  });
});
