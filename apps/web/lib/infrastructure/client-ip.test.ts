import { describe, expect, it } from "vitest";
import { clientIp, clientNetwork } from "./client-ip";

describe("clientIp", () => {
  it.each(["192.0.2.7", "2001:db8::7"])("reads %s from the header CloudFront writes (S1)", (ip) => {
    expect(clientIp(new Headers({ "x-viewer-ip": ip }))).toBe(ip);
  });

  it("ignores x-forwarded-for, which the visitor can write (S1)", () => {
    expect(clientIp(new Headers({ "x-viewer-ip": "192.0.2.7", "x-forwarded-for": "203.0.113.9" }))).toBe("192.0.2.7");
    expect(clientIp(new Headers({ "x-forwarded-for": "203.0.113.9" }))).toBe("unknown");
  });

  it.each(["", "no-ip", "192.0.2.7, 203.0.113.9"])("treats %j as unknown (S1)", (value) => {
    expect(clientIp(new Headers({ "x-viewer-ip": value }))).toBe("unknown");
  });
});

describe("clientNetwork", () => {
  it.each(["192.0.2.7", "unknown"])("keeps %s as is (S2)", (ip) => {
    expect(clientNetwork(ip)).toBe(ip);
  });

  it("groups the IPv6 addresses of one /64 however they are written (S2)", () => {
    const same = ["2001:db8:1:2::7", "2001:db8:1:2:ffff:ffff:ffff:ffff", "2001:0DB8:0001:0002:0:0:0:1"];
    expect(new Set(same.map(clientNetwork)).size).toBe(1);
  });

  it("expands :: wherever it falls (S2)", () => {
    expect(clientNetwork("2001:db8::7")).toBe(clientNetwork("2001:db8:0:0:1::"));
    expect(clientNetwork("::1")).toBe(clientNetwork("::2"));
  });

  it("separates two /64 networks (S2)", () => {
    expect(clientNetwork("2001:db8:1:2::7")).not.toBe(clientNetwork("2001:db8:1:3::7"));
    expect(clientNetwork("2001:db8::7")).not.toBe(clientNetwork("2001:db8:0:1::7"));
  });
});
