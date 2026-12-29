import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ headers: vi.fn(), hashIp: vi.fn(), verify: vi.fn(), work: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ headers: h.headers }));
vi.mock("@/lib/auth/require-member", () => ({ requireMember: vi.fn() }));
vi.mock("@/lib/infrastructure/app-secrets", () => ({ appSecret: async () => "configured" }));
vi.mock("@/lib/infrastructure/rate-limit", () => ({ allowAction: async () => true, hashIp: h.hashIp }));
vi.mock("@/lib/composition", () => ({
  searchPatientsUseCase: () => ({ execute: h.work }),
  verifyHumanChallengeUseCase: async () => ({ execute: h.verify }),
  submitSolidarityServiceUseCase: () => ({ execute: h.work }),
  serviceConfirmationMailer: async () => ({ sendConfirmation: vi.fn() }),
  reportServiceUseCase: () => ({ execute: h.work }),
}));

import { searchAction } from "./search";
import { reportServiceAction, submitServiceAction } from "./servicios";

const form = new FormData();
form.set("serviceId", "s1");
form.set("name", "Persona Ficticia");

describe("public actions identify the visitor by the CloudFront header (0043, S1)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.verify.mockResolvedValue(true);
    h.work.mockResolvedValue({ editToken: "t" });
    h.headers.mockResolvedValue(new Headers({ "x-viewer-ip": "192.0.2.7", "x-forwarded-for": "203.0.113.9, 192.0.2.7" }));
  });

  it.each([
    ["search", () => searchAction({ status: "idle" }, form)],
    ["submit", () => submitServiceAction({ status: "idle" }, form)],
    ["report", () => reportServiceAction({ status: "idle" }, form)],
  ])("%s", async (_name, run) => {
    expect((await run()).status).toBe("done");
    expect(h.hashIp).toHaveBeenCalledExactlyOnceWith("192.0.2.7");
    expect(h.verify).toHaveBeenCalledExactlyOnceWith(expect.any(String), "192.0.2.7");
  });
});
