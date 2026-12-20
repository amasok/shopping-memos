// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BackfillError, runBackfill, type BackfillDb } from "../backfill";

/**
 * email-hash の UPDATE が失敗したときの扱い（一意制約の違反 23505 だけを「重複」として数え、ほかのエラーは止める）。
 * 偽の db: 文を順に受け、SET LOCAL には空、SELECT には決めた行、UPDATE には決めたエラーを返す
 */

function fakeDb(updateError: unknown): BackfillDb {
  let n = 0;
  return {
    async transaction(fn) {
      return fn({
        async execute() {
          n++;
          // 1: SET LOCAL、2: SELECT（1 行）、3: SET LOCAL、4: UPDATE。そのあとは空
          if (n === 2)
            return [
              {
                id: "00000000-0000-4000-8000-000000000001",
                email: "someone@example.com",
              },
            ];
          if (n === 4) throw updateError;
          return [];
        },
      });
    },
  };
}

beforeEach(() => {
  vi.stubEnv(
    "FIELD_ENCRYPTION_KEYS",
    "1:dGVzdC1vbmx5LWZpZWxkLWtleS12MS0wMDAwMDAwMDA=",
  );
  vi.stubEnv("FIELD_ENCRYPTION_ACTIVE_KEY", "1");
  vi.stubEnv(
    "EMAIL_LOOKUP_KEY",
    "dGVzdC1vbmx5LWVtYWlsLWxvb2t1cC1rZXktMDAwMDA=",
  );
});
afterEach(() => vi.unstubAllEnvs());

describe("email-hash の UPDATE の失敗", () => {
  it("23505（直接）は重複として数える", async () => {
    const result = await runBackfill(
      fakeDb(Object.assign(new Error("dup"), { code: "23505" })),
      "email-hash",
    );
    expect(result).toMatchObject({ processed: 0, failed: { duplicate: 1 } });
  });

  it("23505（cause の中）も重複として数える", async () => {
    const result = await runBackfill(
      fakeDb(
        new Error("Failed query", {
          cause: Object.assign(new Error("dup"), { code: "23505" }),
        }),
      ),
      "email-hash",
    );
    expect(result).toMatchObject({ failed: { duplicate: 1 } });
  });

  it.each(["22P02", "57014", "40P01", "08006", undefined])(
    "SQLSTATE %s は重複とは数えず、BackfillError で止める",
    async (code) => {
      const error = await runBackfill(
        fakeDb(Object.assign(new Error('値 "牛乳"'), { code })),
        "email-hash",
      ).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(BackfillError);
      expect(
        `${(error as Error).message} ${JSON.stringify(error)}`,
      ).not.toContain("牛乳");
    },
  );

  it("code が 23505 という文字列でない値（数値・メールなど）は重複とは数えない", async () => {
    for (const code of [23505, "23505 ", "x@example.com"]) {
      const error = await runBackfill(
        fakeDb(Object.assign(new Error("x"), { code })),
        "email-hash",
      ).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(BackfillError);
    }
  });
});
