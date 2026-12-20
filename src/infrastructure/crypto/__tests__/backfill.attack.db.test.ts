// @vitest-environment node
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

/**
 * 書き戻しのバッチ（#297 段階 3）を壊しにいく実 DB のテスト。
 * 書き戻しは DB 全体を書き換えるので、専用の DB を作ってマイグレーションを当て、終わったら消す（backfill.db.test.ts と同じ）。
 */
const TEST_DB_URL = process.env.DB_TEST_URL;

if (
  TEST_DB_URL &&
  !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)
) {
  throw new Error(
    "DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます",
  );
}

const ENV_NAMES = [
  "FIELD_ENCRYPTION_KEYS",
  "FIELD_ENCRYPTION_ACTIVE_KEY",
  "FIELD_ENCRYPTION_WRITE",
  "DATABASE_URL",
] as const;
const savedEnv = Object.fromEntries(ENV_NAMES.map((n) => [n, process.env[n]]));
function restoreEnv(names: readonly string[] = ENV_NAMES) {
  for (const name of names) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
}

const HOUR_AGO = new Date(Date.now() - 3600_000);
const k1 = "1:dGVzdC1vbmx5LWZpZWxkLWtleS12MS0wMDAwMDAwMDA=";
const k2 = `2:${Buffer.from("test-only-field-key-v2-000000000").toString("base64")}`;

describe.skipIf(!TEST_DB_URL)("書き戻しのバッチへの攻撃（実 DB）", () => {
  const dbName = `sm_backfill_atk_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  type Ctx = {
    admin: import("postgres").Sql;
    raw: import("postgres").Sql;
    db: typeof import("@/infrastructure/db/drizzle/client").db;
    backfill: typeof import("../backfill");
    cipher: typeof import("../fieldCipher");
    keyring: typeof import("../keyring");
    email: typeof import("../emailLookup");
  };
  let ctx: Ctx;

  beforeAll(async () => {
    const postgres = (await import("postgres")).default;
    const admin = postgres(TEST_DB_URL!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE DATABASE "${dbName}"`);
    const url = new URL(TEST_DB_URL!);
    url.pathname = `/${dbName}`;
    process.env.DATABASE_URL = url.toString();
    const raw = postgres(url.toString(), {
      max: 4,
      prepare: false,
      onnotice: () => {},
    });
    const { drizzle } = await import("drizzle-orm/postgres-js");
    const { migrate } = await import("drizzle-orm/postgres-js/migrator");
    await migrate(drizzle(raw), {
      migrationsFolder: path.resolve(
        import.meta.dirname,
        "../../db/drizzle/migrations",
      ),
    });
    ctx = {
      admin,
      raw,
      db: (await import("@/infrastructure/db/drizzle/client")).db,
      backfill: await import("../backfill"),
      cipher: await import("../fieldCipher"),
      keyring: await import("../keyring"),
      email: await import("../emailLookup"),
    };
  }, 60_000);

  afterAll(async () => {
    restoreEnv();
    await ctx?.raw.end();
    await ctx?.admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await ctx?.admin.end();
  });

  beforeEach(async () => {
    restoreEnv([
      "FIELD_ENCRYPTION_KEYS",
      "FIELD_ENCRYPTION_ACTIVE_KEY",
      "FIELD_ENCRYPTION_WRITE",
    ]);
    await ctx.raw`TRUNCATE users, groups, items, tags, shopping_lists, list_items, sync_operations, passkeys CASCADE`;
  });

  const aad = (table: string, column: string) =>
    ctx.cipher.fieldAad(table, column);
  const encrypt = (value: string, table: string, column: string) =>
    ctx.cipher.encryptField(
      value,
      aad(table, column),
      ctx.keyring.currentFieldKeyring(),
    );
  const decrypt = (value: string, table: string, column: string) =>
    ctx.cipher.decryptField(
      value,
      aad(table, column),
      ctx.keyring.currentFieldKeyring(),
    );
  const run = (
    action: import("../backfill").BackfillAction,
    options?: import("../backfill").BackfillOptions,
  ) => ctx.backfill.runBackfill(ctx.db, action, options);

  async function newUser(): Promise<string> {
    const id = crypto.randomUUID();
    const email = `${id}@example.com`;
    await ctx.raw`INSERT INTO users (id, email, email_hash) VALUES (${id}, ${encrypt(email, "users", "email")}, ${ctx.email.emailLookupHash(email)})`;
    return id;
  }

  async function plainItem(
    user: string,
    name: string,
    memo: string | null = null,
    id: string = crypto.randomUUID(),
  ): Promise<string> {
    await ctx.raw`INSERT INTO items (id, name, memo, user_id, updated_at, field_modified_at)
      VALUES (${id}, ${name}, ${memo}, ${user}, ${HOUR_AGO.toISOString()}, ${JSON.stringify({ name: HOUR_AGO.toISOString() })}::jsonb)`;
    return id;
  }

  async function rawName(id: string): Promise<string | undefined> {
    const [row] = await ctx.raw<
      { name: string }[]
    >`SELECT name FROM items WHERE id = ${id}`;
    return row?.name;
  }

  async function itemsNameStatus() {
    const status = (await run(
      "status",
    )) as import("../backfill").BackfillStatusResult;
    return status.columns.find((c) => c.column === "items.name")!;
  }

  describe("同時に書き換えられた行", () => {
    it("encrypt を 2 つ同時に流しても、二重に暗号化されず全部の値が元に戻る", async () => {
      const user = await newUser();
      const originals = new Map<string, string>();
      for (let i = 0; i < 120; i++) {
        const name = `商品-${i}`;
        originals.set(await plainItem(user, name), name);
      }
      const [a, b] = await Promise.all([
        run("encrypt", { limit: 1000 }),
        run("encrypt", { limit: 1000 }),
      ]);
      expect(
        (a as { processed: number }).processed +
          (b as { processed: number }).processed,
      ).toBe(120);
      for (const [id, name] of originals) {
        expect(decrypt((await rawName(id))!, "items", "name")).toBe(name);
      }
      expect((await itemsNameStatus()).plaintext).toBe(0);
    });

    it("rekey を 2 つ同時に流しても、全部の値が元に戻り古い版が残らない", async () => {
      process.env.FIELD_ENCRYPTION_KEYS = k1;
      process.env.FIELD_ENCRYPTION_ACTIVE_KEY = "1";
      const user = await newUser();
      const originals = new Map<string, string>();
      for (let i = 0; i < 60; i++) {
        const name = `商品-${i}`;
        originals.set(
          await plainItem(user, encrypt(name, "items", "name")),
          name,
        );
      }
      process.env.FIELD_ENCRYPTION_KEYS = `${k1},${k2}`;
      process.env.FIELD_ENCRYPTION_ACTIVE_KEY = "2";
      await Promise.all([
        run("rekey", { limit: 1000 }),
        run("rekey", { limit: 1000 }),
      ]);
      for (const [id, name] of originals) {
        const value = (await rawName(id))!;
        expect(value.startsWith("s1.2.")).toBe(true);
        expect(decrypt(value, "items", "name")).toBe(name);
      }
    });

    it("読んだ後に行が消されても、落ちずに飛ばした件数に数える", async () => {
      const user = await newUser();
      const id = await plainItem(user, "牛乳");
      const result = await run("encrypt", {
        afterRead: async (row) => {
          if (row.id === id) await ctx.raw`DELETE FROM items WHERE id = ${id}`;
        },
      });
      expect(result).toMatchObject({ processed: 0, skipped: 1, remaining: 0 });
    });

    it("読んだ後に email が書き換えられたら、email-hash は古いアドレスの HMAC を書かない", async () => {
      const id = crypto.randomUUID();
      await ctx.raw`INSERT INTO users (id, email) VALUES (${id}, 'old@example.com')`;
      const result = await run("email-hash", {
        afterRead: async (row) => {
          if (row.id === id)
            await ctx.raw`UPDATE users SET email = 'new@example.com' WHERE id = ${id}`;
        },
      });
      expect(result).toMatchObject({ processed: 0, skipped: 1, remaining: 1 });
      const [row] = await ctx.raw<
        { email_hash: string | null }[]
      >`SELECT email_hash FROM users WHERE id = ${id}`;
      expect(row.email_hash).toBeNull();
    });

    it("読んだ後に別の経路が email_hash を入れた行は上書きしない", async () => {
      const id = crypto.randomUUID();
      const other = ctx.email.emailLookupHash("other@example.com");
      await ctx.raw`INSERT INTO users (id, email) VALUES (${id}, 'mine@example.com')`;
      await run("email-hash", {
        afterRead: async (row) => {
          if (row.id === id)
            await ctx.raw`UPDATE users SET email_hash = ${other} WHERE id = ${id}`;
        },
      });
      const [row] = await ctx.raw<
        { email_hash: string | null }[]
      >`SELECT email_hash FROM users WHERE id = ${id}`;
      expect(row.email_hash).toBe(other);
    });
  });

  describe("limit と進み方", () => {
    it("limit 1 は、列をまたいでも合わせて 1 行だけ書く", async () => {
      const user = await newUser();
      await plainItem(user, "a", "m");
      await plainItem(user, "b", "m");
      await ctx.raw`INSERT INTO tags (id, name, user_id) VALUES (${crypto.randomUUID()}, 'tag', ${user})`;
      const result = await run("encrypt", { limit: 1 });
      expect(result).toMatchObject({ processed: 1, skipped: 0 });
    });

    it("復号できない行が 1 回に読む件数より多く先にあっても、あとの行まで進む", async () => {
      process.env.FIELD_ENCRYPTION_KEYS = k1;
      process.env.FIELD_ENCRYPTION_ACTIVE_KEY = "1";
      const user = await newUser();
      const undecryptable = `s1.9.${"A".repeat(60)}`;
      // id の順で、復号できない行 1200 件（読む単位 500 の 2 回ぶん超）が、直せる行より先になる
      await ctx.raw`INSERT INTO items (id, name, user_id, updated_at, field_modified_at)
        SELECT ('00000000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid, ${undecryptable}, ${user},
               ${HOUR_AGO.toISOString()}::timestamptz, '{}'::jsonb
        FROM generate_series(1, 1200) AS i`;
      const fixable: string[] = [];
      for (let i = 0; i < 3; i++) {
        const id = `ffffffff-0000-4000-8000-00000000000${i}`;
        fixable.push(
          await plainItem(user, encrypt(`値-${i}`, "items", "name"), null, id),
        );
      }
      process.env.FIELD_ENCRYPTION_KEYS = `${k1},${k2}`;
      process.env.FIELD_ENCRYPTION_ACTIVE_KEY = "2";
      const result = await run("rekey", { limit: 2 });
      expect(result).toMatchObject({ processed: 2, remaining: 1202 }); // 復号できない 1200 + 残りの 1 + ユーザーのメール 1
      expect(
        (result as import("../backfill").BackfillRunResult).failed
          .undecryptable,
      ).toBeGreaterThan(0);
      const versions = await Promise.all(
        fixable.map(async (id) => (await rawName(id))!.split(".")[1]),
      );
      expect(versions.filter((v) => v === "2")).toHaveLength(2);
      // 復号できない行は書き換えない
      const [{ n }] = await ctx.raw<
        { n: number }[]
      >`SELECT count(*)::int AS n FROM items WHERE name = ${undecryptable}`;
      expect(n).toBe(1200);
    });

    it("同じ HMAC の重複が limit 件以上先にあっても、あとのユーザーの email_hash を書く（進まなくならない）", async () => {
      const first = "00000000-0000-4000-8000-000000000001";
      const dup = "00000000-0000-4000-8000-000000000002";
      const next = "00000000-0000-4000-8000-000000000003";
      await ctx.raw`INSERT INTO users (id, email, email_hash) VALUES (${first}, 'x@example.com', ${ctx.email.emailLookupHash("same@example.com")})`;
      await ctx.raw`INSERT INTO users (id, email) VALUES (${dup}, 'same@example.com')`;
      await ctx.raw`INSERT INTO users (id, email) VALUES (${next}, 'next@example.com')`;
      const result = await run("email-hash", { limit: 1 });
      const written = (
        await ctx.raw<
          { email_hash: string | null }[]
        >`SELECT email_hash FROM users WHERE id = ${next}`
      )[0].email_hash;
      expect({
        processed: (result as { processed: number }).processed,
        written: written !== null,
      }).toEqual({
        processed: 1,
        written: true,
      });
    });

    it("email-hash: 正規化できないアドレスは数えて飛ばし、ほかのユーザーは進める", async () => {
      await ctx.raw`INSERT INTO users (id, email) VALUES (${"00000000-0000-4000-8000-000000000001"}, 'not-an-address')`;
      await ctx.raw`INSERT INTO users (id, email) VALUES (${"00000000-0000-4000-8000-000000000002"}, 'ok@example.com')`;
      const result = await run("email-hash", { limit: 1 });
      expect(result).toMatchObject({
        processed: 1,
        failed: { invalid: 1 },
        remaining: 1,
      });
    });
  });

  describe("書き込みの暗号化が off", () => {
    it("encrypt は断り、行は何も変わらない（status・email-hash・rekey は流せる）", async () => {
      process.env.FIELD_ENCRYPTION_WRITE = "off";
      const user = await newUser();
      const id = await plainItem(user, "牛乳");
      await expect(run("encrypt")).rejects.toBeInstanceOf(
        ctx.backfill.BackfillRefusedError,
      );
      expect(await rawName(id)).toBe("牛乳");
      await expect(run("status")).resolves.toMatchObject({
        writeEnabled: false,
      });
      await expect(run("email-hash")).resolves.toMatchObject({
        action: "email-hash",
      });
    });

    it("WRITE が未設定でも encrypt は断る", async () => {
      delete process.env.FIELD_ENCRYPTION_WRITE;
      const user = await newUser();
      const id = await plainItem(user, "牛乳");
      await expect(run("encrypt")).rejects.toBeInstanceOf(
        ctx.backfill.BackfillRefusedError,
      );
      expect(await rawName(id)).toBe("牛乳");
    });
  });

  describe("暗号文の形の判定（SQL と isEnvelope）", () => {
    const body38 = "A".repeat(38);
    const samples = [
      `s1.1.${"A".repeat(37)}`,
      `s1.1.${body38}`,
      `s1.1.${"A".repeat(39)}`,
      `s1.1.${body38}\n`,
      `\ns1.1.${body38}`,
      `s1.1.${"A".repeat(20)}\n${"A".repeat(20)}`,
      `s1.1.${body38}=`,
      `s1.1.${body38}+`,
      `s1.1.${"Ａ".repeat(40)}`,
      `s1.1.${body38}\u0000`.replace("\u0000", ""),
      `S1.1.${body38}`,
      `s1.01.${body38}`,
      `s1.10.${body38}`,
      `s1.1.${"-_".repeat(20)}`,
      `s1..${body38}`,
      `s1.1.${body38}.${body38}`,
      ` s1.1.${body38}`,
      `s1.1.${body38} `,
      "",
      "s1.",
    ];

    it("境目の長さ・非 ASCII・改行を含む値でも、SQL の判定は isEnvelope と同じ答えになる", async () => {
      for (const value of samples) {
        const [row] = await ctx.raw<
          { m: boolean }[]
        >`SELECT ${value}::text ~ ${ctx.cipher.ENVELOPE_SQL_PATTERN} AS m`;
        expect(row.m, JSON.stringify(value)).toBe(ctx.cipher.isEnvelope(value));
      }
    });

    it("暗号文に似た平文（改行つき・短い・非 ASCII）は、暗号化して元に戻せる", async () => {
      const user = await newUser();
      const plain = samples.filter(
        (v) => !ctx.cipher.isEnvelope(v) && v !== "",
      );
      const ids = new Map<string, string>();
      for (const value of plain) ids.set(await plainItem(user, value), value);
      await run("encrypt", { limit: 1000 });
      for (const [id, value] of ids) {
        expect(
          decrypt((await rawName(id))!, "items", "name"),
          JSON.stringify(value),
        ).toBe(value);
      }
    });

    it("空文字の名前も暗号化して元に戻せる", async () => {
      const user = await newUser();
      const id = await plainItem(user, "", "");
      await run("encrypt");
      expect(decrypt((await rawName(id))!, "items", "name")).toBe("");
    });

    it("暗号文の形だが本体が正しくない値は、encrypt で触らず status が復号できない件数に数える", async () => {
      const user = await newUser();
      const odd = `s1.1.${"A".repeat(38)}`;
      const id = await plainItem(user, odd);
      const result = await run("encrypt");
      expect(result).toMatchObject({ processed: 0, remaining: 0 });
      expect(await rawName(id)).toBe(odd);
      expect((await itemsNameStatus()).undecryptable).toBe(1);
    });
  });

  describe("status", () => {
    it("復号できない値・平文があっても、応答に値・メール・id が出ない", async () => {
      const user = await newUser();
      await plainItem(user, "秘密の牛乳", "secret-memo");
      await plainItem(user, `s1.9.${"B".repeat(50)}`);
      const status = await run("status");
      const text = JSON.stringify(status);
      for (const leak of [
        "秘密の牛乳",
        "secret-memo",
        "example.com",
        user,
        "BBBBBBBB",
      ]) {
        expect(text).not.toContain(leak);
      }
    });
  });

  describe("失敗したときのエラー", () => {
    it("DB のエラーが起きても、BackfillError は値・SQL を持たない（読む途中で型が合わない行がある場合）", async () => {
      const user = await newUser();
      await plainItem(user, "牛乳-secret@example.com");
      // 実 DB のエラー（存在しない列への UPDATE は書けないので、statement を壊す代わりに、テーブルを一時的にリネーム）
      await ctx.raw`ALTER TABLE tags RENAME TO tags_x`;
      try {
        const error = await run("encrypt").catch((e: unknown) => e);
        expect(error).toBeInstanceOf(ctx.backfill.BackfillError);
        const e = error as import("../backfill").BackfillError;
        const text = `${e.message} ${e.kind} ${e.target} ${JSON.stringify(e)}`;
        expect(text).not.toContain("牛乳");
        expect(text).not.toContain("secret@example.com");
        expect(text).not.toMatch(/select|update/i);
        expect(e.kind).toContain("42P01");
      } finally {
        await ctx.raw`ALTER TABLE tags_x RENAME TO tags`;
      }
    });
  });
});
