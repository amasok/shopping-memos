import { describe, expect, it } from "vitest";
import { getClientIp, toRateLimitKey } from "../client-ip";

describe("toRateLimitKey: 変な入力 (attack)", () => {
  it("未指定アドレス :: は /64 の 0 にそろう", () => {
    expect(toRateLimitKey("::")).toBe("0:0:0:0::/64");
  });
  it("ループバック ::1 と :: は同じ /64 になる", () => {
    expect(toRateLimitKey("::1")).toBe(toRateLimitKey("::"));
  });
  it("IPv4 射影は大文字・0 埋めでも同じ IPv4 になる", () => {
    expect(toRateLimitKey("::FFFF:203.0.113.5")).toBe("203.0.113.5");
    expect(toRateLimitKey("0:0:0:0:0:ffff:cb00:7105")).toBe("203.0.113.5");
  });
  it("IPv4 互換の ::a.b.c.d は IPv4 扱いにせず /64 にする", () => {
    expect(toRateLimitKey("::203.0.113.5")).toBe("0:0:0:0::/64");
  });
  it("256 以上のオクテットを持つ埋め込みは読めない値として小文字のまま返す", () => {
    expect(toRateLimitKey("::FFFF:999.1.1.1")).toBe("::ffff:999.1.1.1");
  });
  it("オクテットが 256 の埋め込みも読めない値として返す (255 は読める)", () => {
    expect(toRateLimitKey("::ffff:1.1.1.256")).toBe("::ffff:1.1.1.256");
    expect(toRateLimitKey("::ffff:1.1.1.255")).toBe("1.1.1.255");
  });
  it("空文字・空白だけは空のキーになる (例外を投げない)", () => {
    expect(toRateLimitKey("")).toBe("");
    expect(toRateLimitKey("   ")).toBe("");
  });
  it("大文字小文字・先頭 0 の違いは同じキーになる", () => {
    expect(toRateLimitKey("2001:DB8:0001:0002::1")).toBe(
      toRateLimitKey("2001:db8:1:2:0:0:0:9"),
    );
  });
  it(":: が 2 回、グループが 9 個、5 桁のグループは読めない値として返し、例外を投げない", () => {
    for (const bad of [
      "1::2::3",
      "1:2:3:4:5:6:7:8:9",
      "12345::1",
      "g::1",
      ":::",
      "1:2:3:4:5:6:7:8::",
    ]) {
      expect(() => toRateLimitKey(bad)).not.toThrow();
      expect(toRateLimitKey(bad)).toBe(bad);
    }
  });
  it("非常に長い入力でも固まらず例外も投げない", () => {
    const long = "1:".repeat(50_000) + "1";
    const start = Date.now();
    expect(() => toRateLimitKey(long)).not.toThrow();
    expect(() => toRateLimitKey("a".repeat(100_000))).not.toThrow();
    expect(Date.now() - start).toBeLessThan(1000);
  });
  it("IPv4 に似た末尾が壊れている場合は読めない値として返す", () => {
    expect(toRateLimitKey("::1.2.3")).toBe("::1.2.3");
  });
  it("/64 の境目: 4 グループ目が違えば別キー、5 グループ目以降だけの違いは同じキー", () => {
    expect(toRateLimitKey("2001:db8:1:2::")).toBe(
      toRateLimitKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd"),
    );
    expect(toRateLimitKey("2001:db8:1:2::")).not.toBe(
      toRateLimitKey("2001:db8:1:3::"),
    );
  });
  it("ゾーン ID だけ違っても同じキー", () => {
    expect(toRateLimitKey("fe80::1%eth0")).toBe(toRateLimitKey("fe80::1%en1"));
  });
});

describe("getClientIp: 変な入力 (attack)", () => {
  it("x-real-ip が空白だけなら x-vercel-forwarded-for に落ちる", () => {
    const h = new Headers({
      "x-real-ip": "   ",
      "x-vercel-forwarded-for": "203.0.113.5",
    });
    expect(getClientIp(h)).toBe("203.0.113.5");
  });
  it("x-vercel-forwarded-for の先頭が空なら unknown", () => {
    expect(
      getClientIp(new Headers({ "x-vercel-forwarded-for": ", 10.0.0.1" })),
    ).toBe("unknown");
  });
  it("x-forwarded-for があっても、x-real-ip が無ければ使わない", () => {
    expect(getClientIp(new Headers({ "x-forwarded-for": "1.2.3.4" }))).toBe(
      "unknown",
    );
  });
});
