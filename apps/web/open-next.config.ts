import type { OpenNextConfig } from "@opennextjs/aws/types/open-next.js";

// Defaults de OpenNext: wrapper aws-lambda + converter aws-apigw-v2 (API Gateway HTTP o Function URL).
// sharp: npm ignora los --arch/--target por defecto (npm 12 los rechaza) y baja el binario del host; --cpu fija arm64.
const config = {
  default: {},
  imageOptimization: {
    install: {
      packages: ["sharp@0.35.4"],
      os: "linux",
      libc: "glibc",
      additionalArgs: "--cpu=arm64",
    },
  },
} satisfies OpenNextConfig;

export default config;
