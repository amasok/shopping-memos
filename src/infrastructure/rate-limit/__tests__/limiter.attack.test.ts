import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLimiter, type RatelimitLike } from "../limiter";

const base = {
  name: "syncPush",
  limit: 2,
  windowSec: 60,
  store: "redis-or-memory" as const,
};
let warn: ReturnType<typeof vi.spyOn>;

function env() {
  vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://example.upstash.io");
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "token");
}
function make(limit: RatelimitLike["limit"]) {
  const fn = vi.fn(limit);
  return { fn, factory: vi.fn(() => ({ limit: fn }) as RatelimitLike) };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-08T00:00:00Z"));
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("createLimiter: 壊しにいく (attack)", () => {
  it("URL のトークンを含むエラーメッセージ以外 (非 Error の throw) でもログに中身を出さない", async () => {
    env();
    const { factory } = make(async () => {
      throw { url: "https://secret@x", token: "SECRET" };
    });
    const l = createLimiter({ ...base, ratelimit: factory });
    await l.check("u");
    const logged = warn.mock.calls.flat().map(String).join(" ");
    expect(logged).not.toContain("SECRET");
    expect(logged).not.toContain("secret@x");
    expect(
      warn.mock.calls.flat().every((a: unknown) => typeof a === "string"),
    ).toBe(true);
  });

  it("文字列を throw されても例外にならずメモリで判定する", async () => {
    env();
    const { factory } = make(async () => {
      throw "boom";
    });
    const l = createLimiter({ ...base, ratelimit: factory });
    expect((await l.check("u")).ok).toBe(true);
  });

  it("ちょうど 30 秒後はまだ飛ばし中、30 秒 + 1ms で問い合わせる", async () => {
    env();
    const { fn, factory } = make(async () => {
      throw new Error("down");
    });
    const l = createLimiter({ ...base, ratelimit: factory });
    await l.check("u");
    expect(fn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(29_999);
    await l.check("u");
    expect(fn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    await l.check("u");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("Redis が復旧したら 31 秒後に Redis の判定へ戻る", async () => {
    env();
    let down = true;
    const { factory } = make(async () => {
      if (down) throw new Error("down");
      return { success: false, reset: Date.now() + 5000 };
    });
    const l = createLimiter({ ...base, ratelimit: factory });
    expect((await l.check("u")).ok).toBe(true);
    down = false;
    vi.advanceTimersByTime(31_000);
    const r = await l.check("u");
    expect(r.ok).toBe(false);
    expect(r.retryAfterSec).toBe(5);
  });

  it("Redis 障害中でもキーごとに独立して数える", async () => {
    env();
    const { factory } = make(async () => {
      throw new Error("down");
    });
    const l = createLimiter({ ...base, ratelimit: factory });
    await l.check("a");
    await l.check("a");
    expect((await l.check("a")).ok).toBe(false);
    expect((await l.check("b")).ok).toBe(true);
  });

  it("時間切れ (success:false, reason:timeout) でも断らずメモリで判定する", async () => {
    env();
    const { factory } = make(async () => ({
      success: false,
      reset: 0,
      reason: "timeout",
    }));
    const l = createLimiter({ ...base, ratelimit: factory });
    expect((await l.check("u")).ok).toBe(true);
  });

  it("reason が timeout 以外 (cacheBlock など) なら Redis の判定をそのまま使う", async () => {
    env();
    const { factory } = make(async () => ({
      success: false,
      reset: Date.now() + 3000,
      reason: "cacheBlock",
    }));
    const l = createLimiter({ ...base, ratelimit: factory });
    expect((await l.check("u")).ok).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it("同時に 10 件呼んでも、メモリの上限 (limit=2) を超えて通さない", async () => {
    const l = createLimiter(base);
    const rs = await Promise.all(
      Array.from({ length: 10 }, () => l.check("u")),
    );
    expect(rs.filter((r) => r.ok)).toHaveLength(2);
  });

  it("Redis 障害中の同時呼び出しでも、メモリの上限を超えて通さない", async () => {
    env();
    const { factory } = make(async () => {
      throw new Error("down");
    });
    const l = createLimiter({ ...base, ratelimit: factory });
    const rs = await Promise.all(
      Array.from({ length: 10 }, () => l.check("u")),
    );
    expect(rs.filter((r) => r.ok)).toHaveLength(2);
  });

  it("環境変数を後から外したら、Redis を呼ばずメモリで数える", async () => {
    env();
    const { fn, factory } = make(async () => ({
      success: true,
      reset: Date.now() + 1000,
    }));
    const l = createLimiter({ ...base, ratelimit: factory });
    await l.check("u");
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "");
    await l.check("u");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("retryAfterSec は 1 以上の整数 (窓が明ける 1ms 前でも)", async () => {
    const l = createLimiter({ ...base, limit: 1 });
    await l.check("u");
    vi.advanceTimersByTime(59_999);
    const r = await l.check("u");
    expect(r.ok).toBe(false);
    expect(r.retryAfterSec).toBe(1);
  });

  it("窓が明けたらメモリの回数が戻る", async () => {
    const l = createLimiter({ ...base, limit: 1 });
    await l.check("u");
    expect((await l.check("u")).ok).toBe(false);
    vi.advanceTimersByTime(60_000);
    expect((await l.check("u")).ok).toBe(true);
  });

  it("大量の別キーでもメモリは落ちない (10,000 超)", async () => {
    const l = createLimiter({ ...base, store: "memory" });
    for (let i = 0; i < 10_500; i++) await l.check(`k${i}`);
    expect((await l.check("new")).ok).toBe(true);
  });
});
