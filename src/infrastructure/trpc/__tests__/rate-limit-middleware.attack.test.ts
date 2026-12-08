// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { TRPCError } from "@trpc/server";
vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }));

import { router, protectedProcedure } from "../server";
import { rateLimit } from "../middleware/rateLimit";
import type { Limiter } from "@/infrastructure/rate-limit/limiter";

function limiter(ok: boolean): Limiter & { check: ReturnType<typeof vi.fn> } {
  return {
    name: "t",
    check: vi.fn(async () => ({ ok, retryAfterSec: 1 })),
    reset: vi.fn(),
  } as never;
}
function caller(
  l: Limiter,
  by: "user" | "ip",
  handler = vi.fn(async () => "ok"),
) {
  const r = router({
    run: protectedProcedure.use(rateLimit(l, by)).mutation(handler),
  });
  return { r, handler };
}

describe("rateLimit ミドルウェア (attack)", () => {
  it("userId が空文字でも数えずに UNAUTHORIZED", async () => {
    const l = limiter(true);
    const { r, handler } = caller(l, "user");
    await expect(
      r.createCaller({ userId: "", clientIp: "1.1.1.1" } as never).run(),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(l.check).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });
  it("limiter が例外を投げたら通さずに失敗する (制限なしで通さない)", async () => {
    const l = limiter(true);
    l.check.mockRejectedValue(new Error("boom"));
    const { r, handler } = caller(l, "user");
    await expect(
      r.createCaller({ userId: "u", clientIp: "1.1.1.1" } as never).run(),
    ).rejects.toThrow();
    expect(handler).not.toHaveBeenCalled();
  });
  it("by=user は IP を変えても同じユーザーなら同じキー", async () => {
    const l = limiter(true);
    const { r } = caller(l, "user");
    await r.createCaller({ userId: "u", clientIp: "1.1.1.1" } as never).run();
    await r.createCaller({ userId: "u", clientIp: "2.2.2.2" } as never).run();
    expect(l.check.mock.calls.map((c) => c[0])).toEqual(["u", "u"]);
  });
  it("by=ip は別ユーザーでも同じ IP なら同じキー、IPv6 は /64", async () => {
    const l = limiter(true);
    const { r } = caller(l, "ip");
    await r
      .createCaller({ userId: "a", clientIp: "2001:db8:1:2::1" } as never)
      .run();
    await r
      .createCaller({ userId: "b", clientIp: "2001:DB8:1:2:ffff::9" } as never)
      .run();
    expect(l.check.mock.calls[0][0]).toBe(l.check.mock.calls[1][0]);
  });
  it("断るときは TOO_MANY_REQUESTS で、メッセージに内部情報を入れない", async () => {
    const l = limiter(false);
    const { r } = caller(l, "user");
    const err = await r
      .createCaller({ userId: "u" } as never)
      .run()
      .catch((e) => e);
    expect(err).toBeInstanceOf(TRPCError);
    expect(err.code).toBe("TOO_MANY_REQUESTS");
    expect(err.message).toBe(
      "リクエストが多すぎます。しばらくしてからお試しください",
    );
  });
});
