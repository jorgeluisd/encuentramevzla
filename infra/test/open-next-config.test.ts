import { describe, expect, it } from "vitest";
import config from "../../apps/web/open-next.config.js";

// npm ignora --arch/--target que OpenNext pasa por defecto (npm 12 los rechaza) e instala el binario del host.
// Solo --cpu selecciona el de la Lambda arm64.
describe("open-next.config image optimization install", () => {
  it("installs sharp for linux arm64 glibc using --cpu, without the flags npm ignores", () => {
    expect(config.imageOptimization?.install).toEqual({
      packages: ["sharp@0.35.4"],
      os: "linux",
      libc: "glibc",
      additionalArgs: "--cpu=arm64",
    });
  });
});
