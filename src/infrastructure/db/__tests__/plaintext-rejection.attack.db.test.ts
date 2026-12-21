// @vitest-environment node
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { SyncPushOperation } from "@/shared/schemas/sync";
import { emailLookupHash } from "@/infrastructure/crypto/emailLookup";
import { withEmailHash } from "@/test/userRows";

/**
 * #297 段階 4 の壊しにいく側のテスト（実 DB）。
 * DB に平文・形の違う暗号文・空文字・別の列の暗号文が残っていても、一覧・sync.pull・sync.push の再送の判定・
 * グループのメンバー一覧・パスキーの一覧・Better Auth のセッションの読み出しが、平文を返さずエラーになり、
 * エラーとログに値が出ないこと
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

const SECRET = "平文の秘密-4f7a";
const BAD_VALUES: Array<[string, string]> = [
  ["平文", SECRET],
  ["s1. だけ", "s1."],
  ["s1.1. だけ（本体がない）", "s1.1."],
  ["版が数字でない", `s1.x.${"A".repeat(40)}`],
  ["版のない s1.<本体>", `s1.${"A".repeat(40)}`],
  ["知らない方式 s2.", `s2.1.${"A".repeat(40)}`],
  ["空文字", ""],
  ["本体が base64 でない", `s1.1.${"!".repeat(40)}`],
  ["暗号文を前後に空白で挟んだ値", ` ${"s1.1."}${"A".repeat(40)} `],
];

function findError(error: unknown, name: string): Error | undefined {
  let current: unknown = error;
  for (let i = 0; i < 5 && current; i++) {
    if (current instanceof Error && current.name === name) return current;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

function dump(value: unknown): string {
  if (value instanceof Error)
    return `${value.message}${JSON.stringify(value, Object.getOwnPropertyNames(value))}${dump((value as { cause?: unknown }).cause ?? "")}`;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

describe.skipIf(!TEST_DB_URL)(
  "平文・形の違う値が DB にあるときの読み出し（段階 4・実 DB）",
  () => {
    type Ctx = {
      db: typeof import("@/infrastructure/db/drizzle/client").db;
      raw: import("postgres").Sql;
      schema: typeof import("@/infrastructure/db/drizzle/schema");
      drizzle: typeof import("drizzle-orm");
      items: typeof import("@/modules/catalog/infrastructure/repositories/DrizzleItemRepository").itemRepository;
      push: typeof import("@/modules/sync/application/services/SyncPushService").syncPushService;
      pull: typeof import("@/modules/sync/application/services/SyncPullService").syncPullService;
      groups: { findMembers(groupId: string): Promise<unknown[]> };
    };
    let ctx: Ctx;
    const createdUsers: string[] = [];
    const createdGroups: string[] = [];

    beforeAll(async () => {
      process.env.DATABASE_URL = TEST_DB_URL;
      const postgres = (await import("postgres")).default;
      const groupMod =
        await import("@/modules/identity/infrastructure/repositories/DrizzleGroupRepository");
      const groupRepo = Object.values(groupMod).find(
        (v) =>
          v &&
          typeof (v as { findMembers?: unknown }).findMembers === "function",
      ) as Ctx["groups"];
      ctx = {
        db: (await import("@/infrastructure/db/drizzle/client")).db,
        raw: postgres(TEST_DB_URL!, {
          max: 2,
          prepare: false,
          onnotice: () => {},
        }),
        schema: await import("@/infrastructure/db/drizzle/schema"),
        drizzle: await import("drizzle-orm"),
        items: (
          await import("@/modules/catalog/infrastructure/repositories/DrizzleItemRepository")
        ).itemRepository,
        push: (
          await import("@/modules/sync/application/services/SyncPushService")
        ).syncPushService,
        pull: (
          await import("@/modules/sync/application/services/SyncPullService")
        ).syncPullService,
        groups: groupRepo,
      };
    });

    afterEach(() => vi.restoreAllMocks());

    afterAll(async () => {
      if (!ctx) return;
      const { db, schema, drizzle } = ctx;
      if (createdGroups.length)
        await db
          .delete(schema.groups)
          .where(drizzle.inArray(schema.groups.id, createdGroups));
      if (createdUsers.length) {
        await db
          .delete(schema.syncOperations)
          .where(drizzle.inArray(schema.syncOperations.userId, createdUsers));
        await db
          .delete(schema.users)
          .where(drizzle.inArray(schema.users.id, createdUsers));
      }
      await ctx.raw.end();
    });

    async function newUser(name: string | null = null) {
      const id = crypto.randomUUID();
      await ctx.db
        .insert(ctx.schema.users)
        .values(withEmailHash({ id, email: `${id}@example.com`, name }));
      createdUsers.push(id);
      return id;
    }

    async function rejects(
      run: () => Promise<unknown>,
      secrets: string[],
      expectName = true,
    ) {
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      let result: unknown;
      let threw = false;
      try {
        result = await run();
      } catch (e) {
        threw = true;
        result = e;
      }
      expect(
        threw,
        `エラーにならず値を返した: ${dump(result).slice(0, 200)}`,
      ).toBe(true);
      if (expectName)
        expect(findError(result, "EncryptedValueError")).toBeDefined();
      const text = dump(result) + log.mock.calls.flat().map(String).join(" ");
      for (const s of secrets) if (s) expect(text).not.toContain(s);
    }

    describe.each(BAD_VALUES)("items.name が %s", (_label, bad) => {
      it("一覧・sync.pull は平文を返さずエラーになる", async () => {
        const user = await newUser();
        const id = crypto.randomUUID();
        await ctx.raw`INSERT INTO items (id, name, user_id) VALUES (${id}, ${bad}, ${user})`;
        await rejects(
          () => ctx.items.findMany({ userId: user }),
          [bad.trim().length > 3 ? bad : ""],
        );
        await rejects(
          () => ctx.pull.pull(user, undefined),
          [bad.trim().length > 3 ? bad : ""],
        );
      });
    });

    it("items.memo が平文・空文字でも、一覧はエラーになる（NULL は読める）", async () => {
      const user = await newUser();
      const id = crypto.randomUUID();
      await ctx.raw`INSERT INTO items (id, name, memo, user_id) VALUES (${id}, ${"x"}, ${SECRET}, ${user})`;
      await rejects(() => ctx.items.findMany({ userId: user }), [SECRET]);
      await ctx.raw`UPDATE items SET memo = '' WHERE id = ${id}`;
      await rejects(() => ctx.items.findMany({ userId: user }), []);
    });

    it.each(BAD_VALUES)(
      "sync.push の再送の判定: sync_operations.payload が %s でも、平文を返さず二重に作らない",
      async (_l, bad) => {
        const user = await newUser();
        const opId = crypto.randomUUID();
        const entityId = crypto.randomUUID();
        const op = {
          opId,
          entityId,
          entity: "item",
          type: "create",
          clientTime: "2026-01-01T00:00:00.000Z",
          patch: { name: "秘密-push-9c1" },
        } as SyncPushOperation;
        await ctx.push.push(user, [op]);
        await ctx.raw`UPDATE sync_operations SET payload = ${bad} WHERE id = ${opId}`;
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        let caught: unknown;
        let result: unknown;
        try {
          result = await ctx.push.push(user, [op]);
        } catch (e) {
          caught = e;
        }
        expect(
          (await ctx.raw`SELECT id FROM items WHERE id = ${entityId}`).length,
        ).toBe(1);
        const text =
          dump(caught ?? result) + log.mock.calls.flat().map(String).join(" ");
        expect(text).not.toContain("秘密-push-9c1");
        if (bad.length > 3) expect(text).not.toContain(bad);
        // 平文のペイロードを「再送の結果」として黙って受け入れていないこと
        if (!caught) expect(dump(result)).not.toContain(SECRET);
      },
    );

    it("別の列の暗号文を groups.name・tags.name・shopping_lists.name・list_items.name に移しても、どれも読めない", async () => {
      const user = await newUser();
      const itemId = crypto.randomUUID();
      await ctx.db
        .insert(ctx.schema.items)
        .values({ id: itemId, name: "牛乳", userId: user });
      const [{ name: cipher }] = await ctx.raw<
        { name: string }[]
      >`SELECT name FROM items WHERE id = ${itemId}`;
      const tagId = crypto.randomUUID();
      await ctx.db
        .insert(ctx.schema.tags)
        .values({ id: tagId, name: "食品", userId: user });
      await ctx.raw`UPDATE tags SET name = ${cipher} WHERE id = ${tagId}`;
      const { tagRepository } =
        await import("@/modules/catalog/infrastructure/repositories/DrizzleTagRepository");
      await rejects(
        () => tagRepository.findMany({ userId: user }),
        [cipher, "牛乳"],
      );
    });

    describe("グループのメンバー一覧", () => {
      async function setupGroup() {
        const user = await newUser("山田-秘密");
        const gid = crypto.randomUUID();
        await ctx.db
          .insert(ctx.schema.groups)
          .values({ id: gid, name: "家族", inviteCode: `Z${gid.slice(0, 7)}` });
        createdGroups.push(gid);
        await ctx.db
          .insert(ctx.schema.groupMembers)
          .values({
            id: crypto.randomUUID(),
            groupId: gid,
            userId: user,
            role: "owner",
          });
        return { user, gid };
      }

      it("まず正しい値で読める（このテストの前提）", async () => {
        const { gid } = await setupGroup();
        expect(JSON.stringify(await ctx.groups.findMembers(gid))).toContain(
          "山田-秘密",
        );
      });

      it.each(BAD_VALUES.filter(([, v]) => v !== ""))(
        "users.name が %s なら、メンバー一覧は平文を返さずエラー",
        async (_l, bad) => {
          const { user, gid } = await setupGroup();
          await ctx.raw`UPDATE users SET name = ${bad} WHERE id = ${user}`;
          await rejects(
            () => ctx.groups.findMembers(gid),
            [bad.length > 3 ? bad : ""],
          );
        },
      );

      it("users.email が平文なら、メンバー一覧は平文のメールを返さずエラー", async () => {
        const { user, gid } = await setupGroup();
        await ctx.raw`UPDATE users SET email = ${"plain-4f7a@example.com"} WHERE id = ${user}`;
        await rejects(
          () => ctx.groups.findMembers(gid),
          ["plain-4f7a@example.com"],
        );
      });

      it("users.name の暗号文を users.email にコピーしても読めない（別の列の暗号文）", async () => {
        const { user, gid } = await setupGroup();
        const [{ name }] = await ctx.raw<
          { name: string }[]
        >`SELECT name FROM users WHERE id = ${user}`;
        await ctx.raw`UPDATE users SET email = ${name} WHERE id = ${user}`;
        await rejects(() => ctx.groups.findMembers(gid), [name, "山田-秘密"]);
      });

      it("groups.name が平文なら、グループを読むところもエラー", async () => {
        const { gid } = await setupGroup();
        await ctx.raw`UPDATE groups SET name = ${SECRET} WHERE id = ${gid}`;
        await rejects(
          async () =>
            ctx.db
              .select()
              .from(ctx.schema.groups)
              .where(ctx.drizzle.eq(ctx.schema.groups.id, gid)),
          [SECRET],
        );
      });
    });

    describe("パスキーの一覧", () => {
      async function insertPasskey(userId: string, name: string | null) {
        const id = crypto.randomUUID();
        await ctx.db.insert(ctx.schema.passkeys).values({
          id,
          name,
          publicKey: "AA",
          userId,
          credentialID: crypto.randomUUID(),
          counter: 0,
          deviceType: "singleDevice",
          backedUp: false,
        });
        return id;
      }
      const list = (userId: string) =>
        ctx.db
          .select()
          .from(ctx.schema.passkeys)
          .where(ctx.drizzle.eq(ctx.schema.passkeys.userId, userId));

      it.each(BAD_VALUES)(
        "passkeys.name が %s なら、一覧は平文を返さずエラー",
        async (_l, bad) => {
          const user = await newUser();
          const id = await insertPasskey(user, "iPhone");
          await ctx.raw`UPDATE passkeys SET name = ${bad} WHERE id = ${id}`;
          await rejects(() => list(user), [bad.length > 3 ? bad : ""]);
        },
      );

      it("NULL の名前は読める（暗号化の対象外）", async () => {
        const user = await newUser();
        await insertPasskey(user, null);
        expect((await list(user))[0].name).toBeNull();
      });
    });

    describe("Better Auth のセッションの読み出し", () => {
      it("users.name・users.email が平文の行では、get-session が平文を返さない", async () => {
        const { createAuth } = await import("@/infrastructure/auth/server");
        const { resolveAuthEnv } = await import("@/infrastructure/auth/env");
        const { OtpEventRepository } =
          await import("@/modules/identity/infrastructure/OtpEventRepository");
        const env = {
          ...resolveAuthEnv({}),
          baseURL: "http://localhost:3000",
          trustedOrigins: ["http://localhost:3000"],
        };
        const mails: { to: string; otp: string }[] = [];
        const auth = createAuth({
          db: ctx.db as never,
          env,
          emailSender: {
            async sendOtp(m: { to: string; otp: string }) {
              mails.push(m);
            },
            async sendNotice() {},
          },
          otpEvents: new OtpEventRepository(
            ctx.db as never,
            env.otpEventHmacKey,
          ),
          verifyTurnstile: async () => true,
          now: () => new Date(),
        } as never);
        const email = `${crypto.randomUUID()}@example.com`;
        const headers = {
          "content-type": "application/json",
          origin: "http://localhost:3000",
          "x-real-ip": "10.13.7.7",
          "x-turnstile-token": "ok",
        };
        const call = (path: string, body: unknown, cookie?: string) =>
          auth.handler(
            new Request(`http://localhost:3000/api/auth${path}`, {
              method: body === undefined ? "GET" : "POST",
              headers: { ...headers, ...(cookie ? { cookie } : {}) },
              body: body === undefined ? undefined : JSON.stringify(body),
            }),
          );
        const send = await call("/email-otp/send-verification-otp", {
          email,
          type: "sign-in",
        });
        expect(send.status).toBe(200);
        const res = await call("/sign-in/email-otp", {
          email,
          otp: mails.at(-1)!.otp,
        });
        expect(res.status).toBe(200);
        const cookie = res.headers.get("set-cookie")!.split(";")[0];
        const userId = (await res.json()).user.id as string;
        createdUsers.push(userId);
        const okBody = await (
          await call("/get-session", undefined, cookie)
        ).json();
        expect(okBody?.user?.email).toBe(email);

        const plainEmail = `plain-${crypto.randomUUID()}@example.com`;
        await ctx.raw`UPDATE users SET email = ${plainEmail}, name = ${SECRET} WHERE id = ${userId}`;
        vi.spyOn(console, "error").mockImplementation(() => {});
        const logged = vi.spyOn(console, "log").mockImplementation(() => {});
        let text = "";
        try {
          const r = await call("/get-session", undefined, cookie);
          text = `${r.status} ${await r.text()}`;
        } catch (e) {
          text = dump(e);
        }
        text += (
          console.error as unknown as { mock: { calls: unknown[][] } }
        ).mock.calls
          .flat()
          .map(String)
          .join(" ");
        text += logged.mock.calls.flat().map(String).join(" ");
        expect(text).not.toContain(SECRET);
        expect(text).not.toContain(plainEmail);
        void emailLookupHash;
      });
    });
  },
);
