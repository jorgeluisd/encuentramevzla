import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("./request-db", () => ({ requestDb: vi.fn() }));
vi.mock("./app-secrets", () => ({ appSecret: async () => "salt" }));

import { hashIp } from "./rate-limit";

describe("hashIp", () => {
  it("gives one hash to the whole IPv6 /64 and another to the next one (S2)", async () => {
    const hash = await hashIp("2001:db8:1:2::7");
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(await hashIp("2001:db8:1:2::8")).toBe(hash);
    expect(await hashIp("2001:db8:1:3::7")).not.toBe(hash);
  });

  it("tells IPv4 addresses apart (S2)", async () => {
    expect(await hashIp("192.0.2.7")).not.toBe(await hashIp("192.0.2.8"));
  });
});
