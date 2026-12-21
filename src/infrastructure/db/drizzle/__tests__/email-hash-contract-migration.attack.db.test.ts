// @vitest-environment node
import { readFileSync } from "node:fs";
import path from "node:path";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * #297 段階 4 の migration 0009（users.email の一意の制約を外し、users.email_hash を NOT NULL）を、
 * 0008 まで当てた DB に当てて確かめる（実 DB）。NULL の行があれば失敗し、途中まで当たらないこと
 *
 * DB_TEST_URL があるときだけ流す。流し方: npm run test:db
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

const MIGRATIONS_DIR = path.resolve(__dirname, "../migrations");
const TARGET_TAG = "0009_297_email_hash_contract";

type Journal = { entries: Array<{ idx: number; tag: string }> };

/** drizzle の migrator と同じく、1 つのトランザクションで `--> statement-breakpoint` ごとに流す */
async function applyMigration(sql: postgres.Sql, tag: string) {
  const file = readFileSync(path.join(MIGRATIONS_DIR, `${tag}.sql`), "utf8");
  await sql.begin(async (tx) => {
    for (const statement of file.split("--> statement-breakpoint")) {
      if (statement.trim()) await tx.unsafe(statement);
    }
  });
}

describe.skipIf(!TEST_DB_URL)(
  "migration 0009 email_hash の契約（実 DB）",
  () => {
    let admin: postgres.Sql;
    const dbs: string[] = [];

    async function freshDb(): Promise<postgres.Sql> {
      const name = `sm_0009_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      await admin.unsafe(`CREATE DATABASE "${name}"`);
      dbs.push(name);
      const url = new URL(TEST_DB_URL!);
      url.pathname = `/${name}`;
      const sql = postgres(url.toString(), { max: 1, onnotice: () => {} });
      const journal: Journal = JSON.parse(
        readFileSync(path.join(MIGRATIONS_DIR, "meta/_journal.json"), "utf8"),
      );
      const target = journal.entries.find((e) => e.tag === TARGET_TAG);
      expect(target, `${TARGET_TAG} が _journal.json にない`).toBeDefined();
      for (const entry of journal.entries.filter((e) => e.idx < target!.idx))
        await applyMigration(sql, entry.tag);
      return sql;
    }

    beforeAll(async () => {
      admin = postgres(TEST_DB_URL!, { max: 1, onnotice: () => {} });
    });

    afterAll(async () => {
      if (!admin) return;
      for (const name of dbs)
        await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.end();
    });

    const constraintNames = (sql: postgres.Sql) =>
      sql<
        { conname: string }[]
      >`SELECT conname FROM pg_constraint WHERE conrelid = 'users'::regclass`;
    const emailHashNullable = async (sql: postgres.Sql) =>
      (
        await sql<
          { is_nullable: string }[]
        >`SELECT is_nullable FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'email_hash'`
      )[0].is_nullable;

    it("0008 までの DB は、email_hash が NULL 可で users.email に一意の制約がある（前提）", async () => {
      const sql = await freshDb();
      expect(await emailHashNullable(sql)).toBe("YES");
      expect((await constraintNames(sql)).map((c) => c.conname)).toContain(
        "users_email_unique",
      );
      await sql.end();
    });

    it("email_hash が全行にあれば当たり、制約が外れ NOT NULL になる。行は変わらない", async () => {
      const sql = await freshDb();
      await sql`INSERT INTO users (id, email, email_hash) VALUES ('a', 'a@example.com', 'ha'), ('b', 'b@example.com', 'hb')`;
      await applyMigration(sql, TARGET_TAG);
      expect(await emailHashNullable(sql)).toBe("NO");
      expect((await constraintNames(sql)).map((c) => c.conname)).not.toContain(
        "users_email_unique",
      );
      expect(
        (await sql`SELECT id, email, email_hash FROM users ORDER BY id`).map(
          (r) => r.email_hash,
        ),
      ).toEqual(["ha", "hb"]);
      // email の重複は許し、email_hash の重複は一意のインデックスで止める
      await sql`INSERT INTO users (id, email, email_hash) VALUES ('c', 'a@example.com', 'hc')`;
      await expect(
        sql`INSERT INTO users (id, email, email_hash) VALUES ('d', 'd@example.com', 'ha')`,
      ).rejects.toThrow();
      await expect(
        sql`INSERT INTO users (id, email) VALUES ('e', 'e@example.com')`,
      ).rejects.toThrow(/null value|not-null/i);
      await sql.end();
    });

    it("ユーザーが 0 件の DB にも当たる", async () => {
      const sql = await freshDb();
      await applyMigration(sql, TARGET_TAG);
      expect(await emailHashNullable(sql)).toBe("NO");
      await sql.end();
    });

    it("email_hash が NULL の行が 1 つでもあれば失敗し、一意の制約も外れず途中まで当たらない", async () => {
      const sql = await freshDb();
      await sql`INSERT INTO users (id, email, email_hash) VALUES ('a', 'a@example.com', 'ha'), ('b', 'b@example.com', NULL)`;
      await expect(applyMigration(sql, TARGET_TAG)).rejects.toThrow(
        /null|not-null/i,
      );
      expect(await emailHashNullable(sql)).toBe("YES");
      expect((await constraintNames(sql)).map((c) => c.conname)).toContain(
        "users_email_unique",
      );
      // 失敗したあとも、重複した email は今までどおり入らない（一意の制約が残っている）
      await expect(
        sql`INSERT INTO users (id, email, email_hash) VALUES ('c', 'a@example.com', 'hc')`,
      ).rejects.toThrow();
      await sql.end();
    });

    it("NULL の行を埋めたあとに流し直すと当たる（失敗は繰り返せる）", async () => {
      const sql = await freshDb();
      await sql`INSERT INTO users (id, email, email_hash) VALUES ('b', 'b@example.com', NULL)`;
      await expect(applyMigration(sql, TARGET_TAG)).rejects.toThrow();
      await sql`UPDATE users SET email_hash = 'hb' WHERE id = 'b'`;
      await applyMigration(sql, TARGET_TAG);
      expect(await emailHashNullable(sql)).toBe("NO");
      await sql.end();
    });

    it("email_hash が空文字の行は、NOT NULL は通り、一意のインデックスで 2 件目を止める", async () => {
      const sql = await freshDb();
      await sql`INSERT INTO users (id, email, email_hash) VALUES ('a', 'a@example.com', '')`;
      await applyMigration(sql, TARGET_TAG);
      await expect(
        sql`INSERT INTO users (id, email, email_hash) VALUES ('b', 'b@example.com', '')`,
      ).rejects.toThrow();
      await sql.end();
    });
  },
);
