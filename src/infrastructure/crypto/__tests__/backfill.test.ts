// @vitest-environment node
import { describe, expect, it } from "vitest";
import { DrizzleQueryError } from "drizzle-orm";
import {
  BackfillError,
  BackfillRefusedError,
  runBackfill,
  type BackfillDb,
} from "../backfill";

/** 1 つ目の文（SET LOCAL）は通し、2 つ目で DB のエラーを投げる db */
function failingDb(): BackfillDb {
  return {
    async transaction(fn) {
      let n = 0;
      return fn({
        async execute() {
          n++;
          if (n === 1) return [];
          throw new DrizzleQueryError(
            'select "id", "name" from "items" where ...',
            ["牛乳", "secret@example.com"],
            Object.assign(new Error('invalid input "牛乳"'), {
              name: "PostgresError",
              code: "57014",
            }),
          );
        },
      });
    },
  };
}

describe("runBackfill の失敗", () => {
  it.each(["encrypt", "rekey", "status"] as const)(
    "%s: DB のエラーは、列の名前とエラーの種類だけを持つ BackfillError になる（値・cause を持たない）",
    async (action) => {
      const error = await runBackfill(failingDb(), action).catch(
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(BackfillError);
      const e = error as BackfillError;
      expect(e.target).toMatch(/^[a-z_]+\.[a-z_]+$/);
      expect(e.kind).toBe("DrizzleQueryError/PostgresError (57014)");
      expect(e.cause).toBeUndefined();
      const text = `${e.message} ${JSON.stringify(e)}`;
      expect(text).not.toContain("牛乳");
      expect(text).not.toContain("secret@example.com");
      expect(text).not.toContain("select");
    },
  );

  it.each([0, 1001, 1.5, Number.NaN])("limit が %s なら断る", async (limit) => {
    await expect(
      runBackfill(failingDb(), "rekey", { limit }),
    ).rejects.toBeInstanceOf(BackfillRefusedError);
  });

  it.each(["email-hash", "drop", ""])(
    "知らない action（段階 4 で外した email-hash を含む）は断り、DB に触らない: %s",
    async (action) => {
      let touched = false;
      const db: BackfillDb = {
        async transaction() {
          touched = true;
          throw new Error("呼ばれてはいけない");
        },
      };
      await expect(
        runBackfill(db, action as unknown as Parameters<typeof runBackfill>[1]),
      ).rejects.toBeInstanceOf(BackfillRefusedError);
      expect(touched).toBe(false);
    },
  );
});
