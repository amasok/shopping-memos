// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** 保守用の API を壊しにいくテスト（トークンの比べ方・本文の大きさ・ログ）。書き戻しの本体は差し替える */

const runBackfill = vi.fn();

vi.mock("@/infrastructure/db/drizzle/client", () => ({ db: {} }));
vi.mock("@/modules/e2ee/infrastructure/e2eeStatus", () => ({ readE2eeStatus: async () => ({ columns: [], users: {} }) }));
vi.mock("@/infrastructure/crypto/backfill", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/infrastructure/crypto/backfill")>();
  return {
    ...actual,
    runBackfill: (...args: unknown[]) => runBackfill(...args),
  };
});

const TOKEN = "maintenance-token-for-tests-0123456789";

async function post(
  authorization: string | null,
  raw: string = JSON.stringify({ action: "status" }),
): Promise<Response> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (authorization !== null) headers.authorization = authorization;
  const { POST } = await import("../route");
  return POST(
    new Request("http://localhost/api/maintenance/encryption", {
      method: "POST",
      headers,
      body: raw,
    }),
  );
}

beforeEach(() => {
  runBackfill.mockReset();
  runBackfill.mockResolvedValue({ action: "status" });
  vi.stubEnv("MAINTENANCE_TOKEN", TOKEN);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("トークンの比べ方への攻撃", () => {
  const wrong: [string, string][] = [
    ["1 文字だけ短い", `Bearer ${TOKEN.slice(0, -1)}`],
    ["1 文字だけ長い", `Bearer ${TOKEN}x`],
    ["末尾が 1 文字違う", `Bearer ${TOKEN.slice(0, -1)}X`],
    ["先頭が 1 文字違う", `Bearer X${TOKEN.slice(1)}`],
    ["大文字小文字が違う", `Bearer ${TOKEN.toUpperCase()}`],
    ["1 文字", "Bearer a"],
    ["とても長い", `Bearer ${"a".repeat(100_000)}`],
    ["Bearer の後ろの空白が 2 つ", `Bearer  ${TOKEN}`],
    ["Bearer の後ろがタブ", `Bearer\t${TOKEN}`],
    ["Bearer の小文字", `bearer ${TOKEN}`],
    ["BEARER の大文字", `BEARER ${TOKEN}`],
    ["Basic", `Basic ${TOKEN}`],
    ["スキームなし", TOKEN],
    ["Bearer だけ", "Bearer"],
    ["Bearer と空白だけ", "Bearer "],
    ["トークンの途中に空白", `Bearer ${TOKEN.slice(0, 10)} ${TOKEN.slice(10)}`],
    ["トークンを 2 つ", `Bearer ${TOKEN} ${TOKEN}`],
    ["トークンの後ろにカンマ", `Bearer ${TOKEN},`],
  ];
  it.each(wrong)(
    "%s: 404 を返し、書き戻しを流さない",
    async (_name, header) => {
      const res = await post(header);
      expect(res.status).toBe(404);
      expect(await res.text()).toBe("");
      expect(runBackfill).not.toHaveBeenCalled();
    },
  );

  it("トークンが合えば、前後の空白は Headers が落とすので通る（正しい形は通る）", async () => {
    const res = await post(`Bearer ${TOKEN} `);
    expect(res.status).toBe(200);
  });

  it("トークンが違うときの 404 は、ヘッダーも本文も正しいトークンのときの 400 と区別できない値を含まない", async () => {
    const wrongRes = await post(`Bearer nope`, "not json");
    expect(wrongRes.status).toBe(404);
    expect(await wrongRes.text()).toBe("");
  });

  it("MAINTENANCE_TOKEN が 31 文字なら、同じ値を送っても 404", async () => {
    const short = TOKEN.slice(0, 31);
    vi.stubEnv("MAINTENANCE_TOKEN", short);
    expect((await post(`Bearer ${short}`)).status).toBe(404);
    expect(runBackfill).not.toHaveBeenCalled();
  });

  it("MAINTENANCE_TOKEN が空文字でも、空のトークンを送っても 404", async () => {
    vi.stubEnv("MAINTENANCE_TOKEN", "");
    expect((await post("Bearer ")).status).toBe(404);
    expect((await post("Bearer x")).status).toBe(404);
  });

  it("Authorization が空のときも 404", async () => {
    expect((await post("")).status).toBe(404);
  });
});

describe("本文への攻撃", () => {
  const pad = (n: number) => " ".repeat(n);

  it("本文がちょうど 1024 バイトなら通り、1025 バイトなら 400", async () => {
    const base = '{"action":"status"}';
    expect(
      (await post(`Bearer ${TOKEN}`, base + pad(1024 - base.length))).status,
    ).toBe(200);
    expect(
      (await post(`Bearer ${TOKEN}`, base + pad(1025 - base.length))).status,
    ).toBe(400);
  });

  it("文字数は 1024 以下でも、バイト数が超える本文は 400", async () => {
    // 空白で 1000 文字 + 全角空白（3 バイト）10 文字 = 1010 文字・1030 バイト。JSON の空白は全角を許さないので別の形で確かめる
    const body = `{"action":"status","x":"${"あ".repeat(400)}"}`;
    expect(body.length).toBeLessThan(1024);
    expect(Buffer.byteLength(body)).toBeGreaterThan(1024);
    const res = await post(`Bearer ${TOKEN}`, body);
    expect(res.status).toBe(400);
    expect(runBackfill).not.toHaveBeenCalled();
  });

  it.each([
    ["空", ""],
    ["null", "null"],
    ["配列", "[]"],
    ["文字列", '"status"'],
    ["数値", "1"],
    ["action なし", "{}"],
    ["action が配列", '{"action":["status"]}'],
    ["action が大文字", '{"action":"STATUS"}'],
    ["知らない action", '{"action":"drop"}'],
    ["段階 4 で外した email-hash", '{"action":"email-hash"}'],
    ["余計なキー", '{"action":"status","force":true}'],
    ["__proto__ のキー", '{"action":"status","__proto__":{"x":1}}'],
    ["limit が小数", '{"action":"rekey","limit":1.5}'],
    ["limit が文字列", '{"action":"rekey","limit":"5"}'],
    ["limit が 0", '{"action":"rekey","limit":0}'],
    ["limit が負", '{"action":"rekey","limit":-1}'],
    ["limit が 1001", '{"action":"rekey","limit":1001}'],
    ["limit が null", '{"action":"rekey","limit":null}'],
    ["limit が巨大", '{"action":"rekey","limit":1e400}'],
    ["limit が真偽値", '{"action":"rekey","limit":true}'],
    ["途中で切れた JSON", '{"action":"status"'],
  ])("%s は 400 で、書き戻しを流さない", async (_name, raw) => {
    const res = await post(`Bearer ${TOKEN}`, raw);
    expect(res.status).toBe(400);
    expect(runBackfill).not.toHaveBeenCalled();
  });

  it("limit が 1e3（= 1000）なら通る", async () => {
    const res = await post(`Bearer ${TOKEN}`, '{"action":"rekey","limit":1e3}');
    expect(res.status).toBe(200);
    expect(runBackfill).toHaveBeenCalledWith(expect.anything(), "rekey", {
      limit: 1000,
    });
  });

  it("400 の応答はキーの名前や入力の値を返さない", async () => {
    const res = await post(
      `Bearer ${TOKEN}`,
      '{"action":"status","secret-key":"牛乳"}',
    );
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).not.toContain("secret-key");
    expect(text).not.toContain("牛乳");
  });
});

describe("失敗したときのログ", () => {
  it("ログにトークンも、エラーのメッセージ・params も出ない", async () => {
    runBackfill.mockRejectedValue(
      Object.assign(new Error("Failed query: select 牛乳 secret@example.com"), {
        name: "DrizzleQueryError",
        params: ["牛乳"],
        cause: Object.assign(
          new Error("detail: Key (email)=(secret@example.com)"),
          { name: "PostgresError", code: "23505" },
        ),
      }),
    );
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await post(`Bearer ${TOKEN}`);
    expect(res.status).toBe(500);
    const logged = [...log.mock.calls, ...warn.mock.calls]
      .flat()
      .map((v) => (typeof v === "string" ? v : JSON.stringify(v)))
      .join("\n");
    expect(logged).not.toContain(TOKEN);
    expect(logged).not.toContain("牛乳");
    expect(logged).not.toContain("secret@example.com");
    expect(logged).toContain("23505");
  });

  it("文字列や null を投げられても 500 で、値を出さない", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const thrown of [
      "牛乳 secret@example.com",
      null,
      undefined,
      42,
      { message: "牛乳", params: ["牛乳"] },
    ]) {
      runBackfill.mockRejectedValueOnce(thrown);
      const res = await post(`Bearer ${TOKEN}`);
      expect(res.status).toBe(500);
      expect(await res.text()).toBe("");
    }
    const logged = log.mock.calls
      .flat()
      .map((v) => (typeof v === "string" ? v : JSON.stringify(v)))
      .join("\n");
    expect(logged).not.toContain("牛乳");
    expect(logged).not.toContain("secret@example.com");
  });

  it("409 の応答は断りの文言だけで、環境変数の値を含まない", async () => {
    const { BackfillRefusedError } =
      await import("@/infrastructure/crypto/backfill");
    vi.stubEnv(
      "FIELD_ENCRYPTION_KEYS",
      "1:c2VjcmV0LWtleS1tYXRlcmlhbC0wMDAwMDAwMDAwMDA=",
    );
    runBackfill.mockRejectedValue(
      new BackfillRefusedError("limit は 1〜1000 の整数にしてください"),
    );
    const res = await post(`Bearer ${TOKEN}`, '{"action":"encrypt"}');
    expect(res.status).toBe(409);
    const text = await res.text();
    expect(text).not.toContain("c2VjcmV0");
    expect(text).not.toContain(TOKEN);
  });

  it("すべての応答に Cache-Control: no-store が付く", async () => {
    for (const [header, raw] of [
      [`Bearer ${TOKEN}`, '{"action":"status"}'],
      [`Bearer ${TOKEN}`, "x"],
      ["Bearer nope", "x"],
    ] as const) {
      expect((await post(header, raw)).headers.get("cache-control")).toBe(
        "no-store",
      );
    }
  });
});
