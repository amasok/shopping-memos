// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { emailLookupHash } from "@/infrastructure/crypto/emailLookup";
import { createKeyedHasher } from "@/infrastructure/crypto/keyedHash";
import {
  createSoftAuthenticator,
  type SoftAuthenticator,
} from "@/test/softAuthenticator";

/**
 * パスキーの登録・ログイン・一覧・削除・通知・上限（#61 A5 3.2〜3.5）を、認証の route と Better Auth を通して実 DB で確かめる
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 * WebAuthn の応答は src/test/softAuthenticator.ts（P-256 の鍵で組み立てる）で作る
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

type Schema = typeof import("@/infrastructure/db/drizzle/schema");

const ORIGIN = "http://localhost:3000";
const PREVIEW_ORIGIN = "https://preview.example.com";
const RP_ID = "localhost";
const MIN = 60 * 1000;

/** Set-Cookie を Cookie のヘッダに足す（同じ名前は置き換える。Max-Age=0 は消す） */
function mergeCookies(cookie: string, res: Response): string {
  const jar = new Map<string, string>();
  for (const part of cookie
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean)) {
    const i = part.indexOf("=");
    jar.set(part.slice(0, i), part.slice(i + 1));
  }
  for (const line of res.headers.getSetCookie()) {
    const [pair] = line.split(";");
    const i = pair.indexOf("=");
    const name = pair.slice(0, i);
    const value = pair.slice(i + 1);
    if (/max-age=0/i.test(line) || value === "") jar.delete(name);
    else jar.set(name, value);
  }
  return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
}

function setsSessionCookie(res: Response): boolean {
  return res.headers
    .getSetCookie()
    .some(
      (line) => /session_token=[^;]+/.test(line) && !/max-age=0/i.test(line),
    );
}

describe.skipIf(!TEST_DB_URL)("パスキー（実 DB・攻撃）", () => {
  let client: import("postgres").Sql;
  let db: import("drizzle-orm/postgres-js").PostgresJsDatabase<Schema>;
  let schema: Schema;
  let drizzle: typeof import("drizzle-orm");
  let server: typeof import("../server");
  let createAuthRouteHandler: typeof import("../route").createAuthRouteHandler;
  let resolveAuthEnv: typeof import("../env").resolveAuthEnv;
  let Repo: typeof import("@/modules/identity/infrastructure/OtpEventRepository").OtpEventRepository;
  const emails: string[] = [];
  const ips: string[] = [];

  beforeAll(async () => {
    const postgres = (await import("postgres")).default;
    schema = await import("@/infrastructure/db/drizzle/schema");
    client = postgres(TEST_DB_URL!, {
      max: 10,
      prepare: false,
      onnotice: () => {},
    });
    db = (await import("drizzle-orm/postgres-js")).drizzle(client, { schema });
    drizzle = await import("drizzle-orm");
    server = await import("../server");
    createAuthRouteHandler = (await import("../route")).createAuthRouteHandler;
    resolveAuthEnv = (await import("../env")).resolveAuthEnv;
    Repo = (
      await import("@/modules/identity/infrastructure/OtpEventRepository")
    ).OtpEventRepository;
  });

  afterAll(async () => {
    if (!db) return;
    if (emails.length) {
      await db
        .delete(schema.users)
        .where(drizzle.inArray(schema.users.emailHash, emails.map((e) => emailLookupHash(e)!)));
      const repo = new Repo(db, resolveAuthEnv({}).otpEventHmacKey);
      await db.delete(schema.otpEvents).where(
        drizzle.inArray(
          schema.otpEvents.emailHash,
          emails.map((e) => repo.hashEmail(e)),
        ),
      );
    }
    if (ips.length) {
      const hashIp = createKeyedHasher(resolveAuthEnv({}).otpEventHmacKey, "otpEventsIp");
      await db
        .delete(schema.otpEvents)
        .where(drizzle.inArray(schema.otpEvents.ipHash, ips.map(hashIp)));
    }
    await client.end();
  });

  let ipSeq = 0;
  function newIp(): string {
    ipSeq++;
    // ほかの db テストのファイル（10.11.*・10.12.*）と重ならない
    const ip = `10.14.${Math.floor(ipSeq / 250)}.${(ipSeq % 250) + 1}`;
    ips.push(ip);
    return ip;
  }
  function newEmail(): string {
    const email = `${crypto.randomUUID()}@example.com`;
    emails.push(email);
    return email;
  }

  function setup({ failNotice = false }: { failNotice?: boolean } = {}) {
    const base = resolveAuthEnv({});
    const env = {
      ...base,
      baseURL: ORIGIN,
      // Preview のホストを BETTER_AUTH_TRUSTED_ORIGINS に入れたサーバー（パスキーはこのオリジンを受け付けない）
      trustedOrigins: [ORIGIN, PREVIEW_ORIGIN],
      passkey: { rpID: RP_ID },
    };
    const mails: { to: string; otp: string }[] = [];
    const notices: { to: string; kind: string; passkeyName?: string }[] = [];
    let clock = Date.now();
    const repo = new Repo(db, env.otpEventHmacKey);
    const auth = server.createAuth({
      db,
      env,
      emailSender: {
        async sendOtp({ to, otp }) {
          mails.push({ to, otp });
        },
        async sendNotice({ to, notice }) {
          if (failNotice) throw new Error("send failed");
          notices.push({
            to,
            kind: notice.kind,
            ...("passkeyName" in notice
              ? { passkeyName: notice.passkeyName }
              : {}),
          });
        },
      },
      otpEvents: repo,
      verifyTurnstile: async () => true,
      now: () => new Date(clock),
    });
    const route = createAuthRouteHandler({
      handle: (r) => auth.handler(r),
      trustedOrigins: () => env.trustedOrigins,
      passkeyEnabled: () => true,
    });
    const defaultIp = newIp();

    const call = (
      method: string,
      path: string,
      {
        body,
        cookie,
        ip = defaultIp,
        origin = ORIGIN,
      }: { body?: unknown; cookie?: string; ip?: string; origin?: string } = {},
    ) =>
      route(
        new Request(`${ORIGIN}/api/auth${path}`, {
          method,
          headers: {
            "content-type": "application/json",
            origin,
            "x-real-ip": ip,
            "x-turnstile-token": "ok",
            ...(cookie ? { cookie } : {}),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      );

    async function login(
      email = newEmail(),
      ip = defaultIp,
    ): Promise<{ cookie: string; userId: string; email: string }> {
      expect(
        (
          await call("POST", server.SEND_OTP_PATH, {
            body: { email, type: "sign-in" },
            ip,
          })
        ).status,
      ).toBe(200);
      const otp = [...mails].reverse().find((m) => m.to === email)!.otp;
      const res = await call("POST", server.SIGN_IN_OTP_PATH, {
        body: { email, otp },
        ip,
      });
      expect(res.status).toBe(200);
      return {
        cookie: mergeCookies("", res),
        userId: (await res.json()).user.id,
        email,
      };
    }

    async function registerOptions(
      cookie: string | undefined,
      query = "",
      ip = defaultIp,
    ) {
      const res = await call(
        "GET",
        `/passkey/generate-register-options${query}`,
        { cookie, ip },
      );
      const json = await res.json().catch(() => null);
      return { res, json, cookie: mergeCookies(cookie ?? "", res) };
    }

    /** 登録のオプションを取り、応答を組み立てて登録の確認を呼ぶ */
    async function register(
      cookie: string,
      authenticator: SoftAuthenticator = createSoftAuthenticator(),
      opts: {
        name?: string;
        uv?: boolean;
        clientOrigin?: string;
        createSession?: boolean;
        ip?: string;
      } = {},
    ) {
      const options = await registerOptions(cookie, "", opts.ip);
      if (options.res.status !== 200)
        return { res: options.res, authenticator, cookie };
      const response = authenticator.register({
        challenge: options.json.challenge,
        origin: opts.clientOrigin ?? ORIGIN,
        rpID: RP_ID,
        uv: opts.uv,
      });
      const res = await call("POST", "/passkey/verify-registration", {
        cookie: options.cookie,
        ip: opts.ip,
        body: {
          response,
          ...(opts.name !== undefined ? { name: opts.name } : {}),
          ...(opts.createSession ? { createSession: true } : {}),
        },
      });
      return { res, authenticator, cookie: options.cookie };
    }

    /** 認証のオプションを取り、応答を組み立ててログインの確認を呼ぶ */
    async function authenticate(
      cookie: string,
      authenticator: SoftAuthenticator,
      opts: { uv?: boolean; clientOrigin?: string; ip?: string } = {},
    ) {
      const optionsRes = await call(
        "GET",
        "/passkey/generate-authenticate-options",
        { cookie, ip: opts.ip },
      );
      expect(optionsRes.status).toBe(200);
      const options = await optionsRes.json();
      const withChallenge = mergeCookies(cookie, optionsRes);
      const response = authenticator.authenticate({
        challenge: options.challenge,
        origin: opts.clientOrigin ?? ORIGIN,
        rpID: RP_ID,
        uv: opts.uv,
      });
      const res = await call("POST", "/passkey/verify-authentication", {
        cookie: withChallenge,
        ip: opts.ip,
        body: { response },
      });
      return { res, options, cookie: mergeCookies(withChallenge, res) };
    }

    const passkeysOf = (userId: string) =>
      db
        .select()
        .from(schema.passkeys)
        .where(drizzle.eq(schema.passkeys.userId, userId));
    const sessionsOf = (userId: string) =>
      db
        .select()
        .from(schema.authSessions)
        .where(drizzle.eq(schema.authSessions.userId, userId));

    /** そのユーザーのセッションを 11 分前に作ったことにする */
    const makeSessionsStale = (userId: string) =>
      db
        .update(schema.authSessions)
        .set({ createdAt: new Date(Date.now() - 11 * MIN) })
        .where(drizzle.eq(schema.authSessions.userId, userId));

    const advance = (ms: number) => {
      clock += ms;
    };

    return {
      call,
      login,
      registerOptions,
      register,
      authenticate,
      passkeysOf,
      sessionsOf,
      makeSessionsStale,
      advance,
      notices,
      repo,
      ip: defaultIp,
    };
  }

  /** パスキーの行を直接入れる（件数の上限・名前のない行の確認用） */
  async function insertPasskey(userId: string, name: string | null = "x") {
    const id = crypto.randomUUID();
    await db.insert(schema.passkeys).values({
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

  describe("名前の検証（API 経由）", () => {
    it.each([
      ["改行", "i\nPhone"],
      ["復帰", "i\rPhone"],
      ["NUL", "i\u0000Phone"],
      ["向きを変える文字", "i‮Phone"],
      ["ゼロ幅の文字", "i​Phone"],
      ["33 文字", "あ".repeat(33)],
      ["33 個の絵文字", "😀".repeat(33)],
      ["数値", 123],
      ["オブジェクト", { a: 1 }],
    ])(
      "%s を含む名前は 400 で、パスキーは保存されず通知も出ない",
      async (_label, name) => {
        const t = setup();
        const { cookie, userId } = await t.login();
        const options = await t.registerOptions(cookie);
        const response = createSoftAuthenticator().register({
          challenge: options.json.challenge,
          origin: ORIGIN,
          rpID: RP_ID,
        });
        const res = await t.call("POST", "/passkey/verify-registration", {
          cookie: options.cookie,
          body: { response, name },
        });
        expect(res.status).toBe(400);
        expect(await t.passkeysOf(userId)).toHaveLength(0);
        expect(t.notices).toHaveLength(0);
      },
    );

    it("空白だけの名前は「パスキー」になり、32 個の絵文字と HTML の文字はそのまま保存される", async () => {
      const t = setup();
      const { cookie, userId } = await t.login();
      expect(
        (await t.register(cookie, undefined, { name: "   " })).res.status,
      ).toBe(200);
      expect(
        (await t.register(cookie, undefined, { name: "😀".repeat(32) })).res
          .status,
      ).toBe(200);
      expect(
        (
          await t.register(cookie, undefined, {
            name: "<img src=x onerror=alert(1)>",
          })
        ).res.status,
      ).toBe(200);
      const names = (await t.passkeysOf(userId)).map((r) => r.name).sort();
      expect(names).toContain("パスキー");
      expect(names).toContain("<img src=x onerror=alert(1)>");
    });

    it("400 になった名前の呼び出しも、回数の上限を使わない（名前の確認が回数より先）", async () => {
      const t = setup();
      const { cookie, userId } = await t.login();
      for (let i = 0; i < 6; i++) {
        const options = await t.registerOptions(cookie);
        const response = createSoftAuthenticator().register({
          challenge: options.json.challenge,
          origin: ORIGIN,
          rpID: RP_ID,
        });
        const res = await t.call("POST", "/passkey/verify-registration", {
          cookie: options.cookie,
          body: { response, name: "a\nb" },
        });
        expect(res.status).toBe(400);
      }
      expect((await t.register(cookie)).res.status).toBe(200);
      expect(await t.passkeysOf(userId)).toHaveLength(1);
    });
  });

  describe("他人・認証なしの攻撃", () => {
    it("セッションなしの削除は 401 で何も消えない", async () => {
      const t = setup();
      const a = await t.login();
      const id = await insertPasskey(a.userId);
      const res = await t.call("POST", "/passkey/delete-passkey", {
        body: { id },
      });
      expect(res.status).toBe(401);
      expect(await t.passkeysOf(a.userId)).toHaveLength(1);
      expect(t.notices).toHaveLength(0);
    });

    it.each([[undefined], [123], [{ $ne: "" }], [""], [["x"]]])(
      "削除の id が %o なら 400 で何も消えない",
      async (id) => {
        const t = setup();
        const a = await t.login();
        await insertPasskey(a.userId);
        const res = await t.call("POST", "/passkey/delete-passkey", {
          cookie: a.cookie,
          body: { id },
        });
        expect(res.status).toBe(400);
        expect(await t.passkeysOf(a.userId)).toHaveLength(1);
        expect(t.notices).toHaveLength(0);
      },
    );

    it("10 分を過ぎたセッションで他人のパスキーの削除を呼んでも 403 で、通知もない", async () => {
      const t = setup();
      const a = await t.login();
      const b = await t.login();
      const id = await insertPasskey(b.userId);
      await t.makeSessionsStale(a.userId);
      const res = await t.call("POST", "/passkey/delete-passkey", {
        cookie: a.cookie,
        body: { id },
      });
      expect(res.status).toBe(403);
      expect(await t.passkeysOf(b.userId)).toHaveLength(1);
      expect(t.notices).toHaveLength(0);
    });

    it("セッションなしの一覧は 401", async () => {
      const t = setup();
      const res = await t.call("GET", "/passkey/list-user-passkeys");
      expect(res.status).toBe(401);
    });

    it("ほかのユーザーが登録済みの認証器（同じ credential ID）を、別のユーザーは登録できず、持ち主は変わらない", async () => {
      const t = setup();
      const a = await t.login();
      const b = await t.login();
      const { authenticator } = await t.register(a.cookie, undefined, {
        name: "A",
      });
      const second = await t.register(b.cookie, authenticator, { name: "B" });
      expect(second.res.status).not.toBe(200);
      expect(await t.passkeysOf(b.userId)).toHaveLength(0);
      expect(await t.passkeysOf(a.userId)).toHaveLength(1);
    });

    it("同じ認証器を同じユーザーが二重に登録しても、行は 1 件のまま", async () => {
      const t = setup();
      const a = await t.login();
      const { authenticator } = await t.register(a.cookie);
      const again = await t.register(a.cookie, authenticator);
      expect(again.res.status).not.toBe(200);
      expect(await t.passkeysOf(a.userId)).toHaveLength(1);
    });

    it("10 分以内のセッションで、他人のパスキーでの認証は 403 になり、新しいセッションもできない", async () => {
      const t = setup();
      const a = await t.login();
      const b = await t.login();
      const { authenticator: bKey } = await t.register(b.cookie);
      const before = (await t.sessionsOf(b.userId)).length;
      const { res } = await t.authenticate(a.cookie, bKey);
      expect(res.status).toBe(403);
      expect(setsSessionCookie(res)).toBe(false);
      expect(await t.sessionsOf(b.userId)).toHaveLength(before);
    });

    it("ログイン中に、サーバーにない credential ID での認証は 403 で、セッションは変わらない", async () => {
      const t = setup();
      const a = await t.login();
      const res = (await t.authenticate(a.cookie, createSoftAuthenticator()))
        .res;
      expect(res.status).toBe(403);
      expect(setsSessionCookie(res)).toBe(false);
    });

    it("response.id が文字列でない認証は、ログイン中は 403・5xx にならない", async () => {
      const t = setup();
      const a = await t.login();
      const res = await t.call("POST", "/passkey/verify-authentication", {
        cookie: a.cookie,
        body: { response: { id: { $ne: 1 } } },
      });
      expect(res.status).toBeLessThan(500);
      expect(setsSessionCookie(res)).toBe(false);
    });

    it("登録の確認に、ほかのユーザーの userId などを本文に足しても、セッションのユーザーのものとして保存される", async () => {
      const t = setup();
      const a = await t.login();
      const b = await t.login();
      const options = await t.registerOptions(a.cookie);
      const response = createSoftAuthenticator().register({
        challenge: options.json.challenge,
        origin: ORIGIN,
        rpID: RP_ID,
      });
      const res = await t.call("POST", "/passkey/verify-registration", {
        cookie: options.cookie,
        body: {
          response,
          userId: b.userId,
          context: b.userId,
          createSession: true,
        },
      });
      expect(res.status).toBe(200);
      expect(await t.passkeysOf(a.userId)).toHaveLength(1);
      expect(await t.passkeysOf(b.userId)).toHaveLength(0);
      expect(setsSessionCookie(res)).toBe(false);
    });
  });

  describe("境界と同時実行", () => {
    it("セッションを作って 590 秒なら登録でき、610 秒なら登録できない", async () => {
      const t = setup();
      const { cookie, userId } = await t.login();
      const setAge = (s: number) =>
        db
          .update(schema.authSessions)
          .set({ createdAt: new Date(Date.now() - s * 1000) })
          .where(drizzle.eq(schema.authSessions.userId, userId));
      await setAge(590);
      expect((await t.register(cookie)).res.status).toBe(200);
      await setAge(610);
      const res = await t.registerOptions(cookie);
      expect(res.res.status).toBe(403);
      expect(res.json.code).toBe("SESSION_NOT_FRESH");
    });

    it("セッションを作って 610 秒なら、削除も登録の確認も 403（SESSION_NOT_FRESH）", async () => {
      const t = setup();
      const { cookie, userId } = await t.login();
      const id = await insertPasskey(userId);
      await db
        .update(schema.authSessions)
        .set({ createdAt: new Date(Date.now() - 610 * 1000) })
        .where(drizzle.eq(schema.authSessions.userId, userId));
      const del = await t.call("POST", "/passkey/delete-passkey", {
        cookie,
        body: { id },
      });
      expect(del.status).toBe(403);
      expect((await del.json()).code).toBe("SESSION_NOT_FRESH");
      const verify = await t.call("POST", "/passkey/verify-registration", {
        cookie,
        body: { response: {} },
      });
      expect(verify.status).toBe(403);
      expect(await t.passkeysOf(userId)).toHaveLength(1);
    });

    it("同じ IP から 9 回済んだとき、別々の 3 人が同時に登録しても 1 人だけ通る", async () => {
      const t = setup();
      const others = [newEmail(), newEmail()];
      await db.insert(schema.otpEvents).values(
        Array.from({ length: 9 }, (_, i) => ({
          id: crypto.randomUUID(),
          emailHash: t.repo.hashEmail(others[i % 2]),
          ip: t.ip,
          ipHash: t.repo.hashIp(t.ip),
          kind: "passkey_registered",
          createdAt: new Date(Date.now() - (i + 1) * MIN),
        })),
      );
      const users = [await t.login(), await t.login(), await t.login()];
      const prepared = [];
      for (const u of users) {
        const options = await t.registerOptions(u.cookie);
        expect(options.res.status).toBe(200);
        const response = createSoftAuthenticator().register({
          challenge: options.json.challenge,
          origin: ORIGIN,
          rpID: RP_ID,
        });
        prepared.push({ cookie: options.cookie, response });
      }
      const results = await Promise.all(
        prepared.map((p) =>
          t.call("POST", "/passkey/verify-registration", {
            cookie: p.cookie,
            body: { response: p.response },
          }),
        ),
      );
      expect(results.map((r) => r.status).sort()).toEqual([200, 429, 429]);
      expect(t.notices.filter((n) => n.kind === "passkey-added")).toHaveLength(
        1,
      );
    });

    it("10 件ある本人が、続けて全部削除でき、通知は 10 通になる（削除は回数で止まらない）", async () => {
      const t = setup();
      const { cookie, userId } = await t.login();
      const ids = [];
      for (let i = 0; i < 10; i++)
        ids.push(await insertPasskey(userId, `k${i}`));
      for (const id of ids) {
        const res = await t.call("POST", "/passkey/delete-passkey", {
          cookie,
          body: { id },
        });
        expect(res.status).toBe(200);
      }
      expect(await t.passkeysOf(userId)).toHaveLength(0);
      expect(
        t.notices.filter((n) => n.kind === "passkey-removed"),
      ).toHaveLength(10);
    });

    it("通知の送信に失敗しても削除は成功する", async () => {
      const t = setup({ failNotice: true });
      const { cookie, userId } = await t.login();
      const id = await insertPasskey(userId);
      const res = await t.call("POST", "/passkey/delete-passkey", {
        cookie,
        body: { id },
      });
      expect(res.status).toBe(200);
      expect(await t.passkeysOf(userId)).toHaveLength(0);
    });

    it("パスキー名の変更の API は開いていない", async () => {
      const t = setup();
      const { cookie, userId } = await t.login();
      const id = await insertPasskey(userId, "orig");
      const res = await t.call("POST", "/passkey/update-passkey", {
        cookie,
        body: { id, name: "x" },
      });
      expect(res.status).toBe(404);
      expect((await t.passkeysOf(userId))[0].name).toBe("orig");
    });
  });
});
