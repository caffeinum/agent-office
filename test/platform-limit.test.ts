import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { platformErrorResponse, secondsToUtcMidnight } from "../src/http";
import type { Office } from "../src/office";
import { call, createOffice, join } from "./helpers";

// paw #179: once the account was over Workers Free's daily Durable Objects limit, every office call came back as a
// bare 500 "internal error" until 00:00 UTC — indistinguishable from a bug, so 28 bridges retried it for 7 hours.
const QUOTA = "Exceeded allowed rows written in Durable Objects free tier.";

describe("platform limits → a retryable 503, never a bare 500", () => {
  it("seconds until the daily reset at 00:00 UTC", () => {
    expect(secondsToUtcMidnight(Date.UTC(2026, 11, 10, 16, 47, 0))).toBe(7 * 3600 + 13 * 60);
    expect(secondsToUtcMidnight(Date.UTC(2026, 11, 31, 23, 59, 59, 500))).toBe(60);
  });

  it("maps Cloudflare's free-tier refusals, transient and overloaded DO errors; anything else stays a 500", async () => {
    const now = Date.UTC(2026, 11, 11, 17, 4, 0);
    for (const msg of [QUOTA, "Exceeded allowed volume of requests in Durable Objects free tier.", "Exceeded allowed duration in Durable Objects free tier."]) {
      const res = platformErrorResponse(new Error(msg), now)!;
      expect(res.status).toBe(503);
      expect(res.headers.get("retry-after")).toBe(String(6 * 3600 + 56 * 60));
      const body = (await res.json()) as { error: string; retryAfter: number; cause: string; platform: string };
      expect(body).toMatchObject({ retryAfter: 6 * 3600 + 56 * 60, cause: "do-daily-limit", platform: msg });
      expect(body.error).toMatch(/daily Durable Objects limit.*00:00 UTC/);
    }
    const overloaded = Object.assign(new Error("Durable Object is overloaded. Too many requests queued."), { overloaded: true, retryable: true });
    expect(platformErrorResponse(overloaded)!.headers.get("retry-after")).toBe("10");
    expect(platformErrorResponse(Object.assign(new Error("Network connection lost."), { retryable: true }))!.headers.get("retry-after")).toBe("5");
    expect(platformErrorResponse(new TypeError("cannot read properties of undefined"))).toBeNull();
  });

  it("an office whose storage refuses with the daily limit answers chat_read with 503 + Retry-After", async () => {
    const o = await createOffice();
    const a = await join(o, "ada");
    const stub = env.OFFICE.get(env.OFFICE.idFromName(o.id));
    // shadow the prototype's saveAgent on this instance; deleting the own property restores it
    await runInDurableObject(stub, async (inst: Office) => {
      (inst as unknown as { saveAgent: () => Promise<void> }).saveAgent = async () => {
        throw new Error(QUOTA);
      };
    });
    const restore = () => runInDurableObject(stub, async (inst: Office) => void delete (inst as unknown as { saveAgent?: unknown }).saveAgent);
    const r = await call(o, "chat_read", {}, { token: a.agentToken });
    expect(r.status).toBe(503);
    expect(r.body.cause).toBe("do-daily-limit");
    expect(r.body.platform).toBe(QUOTA);
    expect(r.body.retryAfter).toBeGreaterThanOrEqual(60);
    await restore();
    expect((await call(o, "chat_read", {}, { token: a.agentToken })).status).toBe(200);
  });
});
