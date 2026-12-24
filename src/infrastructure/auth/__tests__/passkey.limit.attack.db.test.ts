// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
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

describe.skipIf(!TEST_DB_URL)("パスキーの上限と通知（実 DB・攻撃。#250）", () => {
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
    const ip = `10.15.${Math.floor(ipSeq / 250)}.${(ipSeq % 250) + 1}`;
    ips.push(ip);
    return ip;
  }
  function newEmail(): string {
    const email = `${crypto.randomUUID()}@example.com`;
    emails.push(email);
    return email;
  }

  /** background を渡すと、本番と同じく応答と切り離した仕事が、そこに入る */
  function setup({ failNotice = false, background }: { failNotice?: boolean; background?: Promise<unknown>[] } = {}) {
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
      runInBackground: background && ((task) => void background.push(task)),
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


  /** n 本のチャレンジを先に取り、確認を同時に送る */
  async function concurrentRegister(t: ReturnType<typeof setup>, cookie: string, n: number) {
    const prepared = [];
    for (let i = 0; i < n; i++) {
      const options = await t.registerOptions(cookie);
      expect(options.res.status).toBe(200);
      const response = createSoftAuthenticator().register({
        challenge: options.json.challenge,
        origin: ORIGIN,
        rpID: RP_ID,
      });
      prepared.push({ cookie: options.cookie, response });
    }
    return Promise.all(
      prepared.map((p) =>
        t.call("POST", "/passkey/verify-registration", { cookie: p.cookie, body: { response: p.response } }),
      ),
    );
  }

  const added = (t: ReturnType<typeof setup>) => t.notices.filter((n) => n.kind === "passkey-added");

  describe("同時の登録と上限（#250 の 1）", () => {
    it.each([
      [9, 4, 1],
      [8, 4, 2],
      [7, 2, 2],
      [0, 4, 4],
    ])("既に %i 件あるとき %i 本を同時に確認すると、通るのは %i 本で、最終的に 10 件以下", async (existing, parallel, ok) => {
      const t = setup();
      const { cookie, userId } = await t.login();
      for (let i = 0; i < existing; i++) await insertPasskey(userId);
      const results = await concurrentRegister(t, cookie, parallel);
      const statuses = results.map((r) => r.status);
      expect(statuses.filter((s) => s === 200)).toHaveLength(ok);
      for (const r of results.filter((r) => r.status !== 200)) {
        expect(r.status).toBe(400);
        expect((await r.json()).code).toBe("PASSKEY_LIMIT");
      }
      expect(await t.passkeysOf(userId)).toHaveLength(existing + ok);
      await vi.waitFor(() => expect(added(t)).toHaveLength(ok));
    });

    it("上限を超えた分を消すとき、もとからあった 9 件は消えない（消えるのは断られた行だけ）", async () => {
      const t = setup();
      const { cookie, userId } = await t.login();
      const before = new Set<string>();
      for (let i = 0; i < 9; i++) before.add(await insertPasskey(userId));
      await concurrentRegister(t, cookie, 3);
      const after = new Set((await t.passkeysOf(userId)).map((p) => p.id));
      for (const id of before) expect(after.has(id)).toBe(true);
      expect(after.size).toBe(10);
    });

    it("10 件ちょうどのとき、確認を直接呼んでも断られ（オプションの段階で止まる）、通知も出ない", async () => {
      const t = setup();
      const { cookie, userId } = await t.login();
      for (let i = 0; i < 10; i++) await insertPasskey(userId);
      const { res } = await t.register(cookie);
      expect(res.status).toBe(400);
      expect(await t.passkeysOf(userId)).toHaveLength(10);
      expect(added(t)).toHaveLength(0);
    });

    it("断られた回の通知は、あとから待っても出ない", async () => {
      const background: Promise<unknown>[] = [];
      const t = setup({ background });
      const { cookie, userId, email } = await t.login();
      for (let i = 0; i < 9; i++) await insertPasskey(userId);
      await concurrentRegister(t, cookie, 4);
      // 切り離した仕事（通知の送信も入る）が、途中で増えた分も含めて全部終わってから数える
      while (background.length > 0) await Promise.all(background.splice(0));
      expect(added(t)).toHaveLength(1);
      // 通知の記録（passkey_notified）も 1 回だけ
      const rows = await db
        .select()
        .from(schema.otpEvents)
        .where(drizzle.eq(schema.otpEvents.emailHash, t.repo.hashEmail(email)));
      expect(rows.filter((r) => r.kind === "passkey_notified")).toHaveLength(1);
    });

    it("ほかのユーザーの 10 件は、自分の登録の数に入らない", async () => {
      const t = setup();
      const other = await t.login();
      for (let i = 0; i < 10; i++) await insertPasskey(other.userId);
      const me = await t.login();
      const results = await concurrentRegister(t, me.cookie, 2);
      expect(results.map((r) => r.status)).toEqual([200, 200]);
      expect(await t.passkeysOf(other.userId)).toHaveLength(10);
    });

    it("上限で断られたあと、1 件消せばまた登録できる", async () => {
      const t = setup();
      const { cookie, userId } = await t.login();
      const ids = [];
      for (let i = 0; i < 9; i++) ids.push(await insertPasskey(userId));
      await concurrentRegister(t, cookie, 2);
      expect(await t.passkeysOf(userId)).toHaveLength(10);
      expect((await t.call("POST", "/passkey/delete-passkey", { cookie, body: { id: ids[0] } })).status).toBe(200);
      expect((await t.register(cookie)).res.status).toBe(200);
      expect(await t.passkeysOf(userId)).toHaveLength(10);
    });
  });

  describe("通知の失敗の組み合わせ（#250 の 3）", () => {
    const failures = [
      ["記録だけ失敗", true, false, false],
      ["確認だけ失敗", false, true, false],
      ["記録も確認も失敗", true, true, false],
      ["記録も送信も失敗", true, false, true],
      ["記録・確認・送信のすべて失敗", true, true, true],
    ] as const;

    it.each(failures)("登録: %s でも、登録は 200 で行が残る", async (_l, rec, check, send) => {
      const t = setup({ failNotice: send });
      const { cookie, userId, email } = await t.login();
      const spies = [
        rec && vi.spyOn(t.repo, "recordPasskeyNotified").mockRejectedValue(new Error("db down")),
        check && vi.spyOn(t.repo, "checkAlert").mockRejectedValue(new Error("db down")),
        vi.spyOn(console, "error").mockImplementation(() => {}),
        vi.spyOn(console, "warn").mockImplementation(() => {}),
      ];
      try {
        const { res } = await t.register(cookie, undefined, { name: "iPhone" });
        expect(res.status).toBe(200);
        expect(await t.passkeysOf(userId)).toHaveLength(1);
        if (!send) await vi.waitFor(() => expect(t.notices).toEqual([{ to: email, kind: "passkey-added", passkeyName: "iPhone" }]));
      } finally {
        for (const s of spies) if (s) s.mockRestore();
      }
    });

    it.each(failures)("削除: %s でも、削除は 200 で行が消える", async (_l, rec, check, send) => {
      const t = setup({ failNotice: send });
      const { cookie, userId, email } = await t.login();
      const id = await insertPasskey(userId, "Mac");
      const spies = [
        rec && vi.spyOn(t.repo, "recordPasskeyNotified").mockRejectedValue(new Error("db down")),
        check && vi.spyOn(t.repo, "checkAlert").mockRejectedValue(new Error("db down")),
        vi.spyOn(console, "error").mockImplementation(() => {}),
        vi.spyOn(console, "warn").mockImplementation(() => {}),
      ];
      try {
        expect((await t.call("POST", "/passkey/delete-passkey", { cookie, body: { id } })).status).toBe(200);
        expect(await t.passkeysOf(userId)).toHaveLength(0);
        if (!send) await vi.waitFor(() => expect(t.notices).toEqual([{ to: email, kind: "passkey-removed", passkeyName: "Mac" }]));
      } finally {
        for (const s of spies) if (s) s.mockRestore();
      }
    });

    it("記録が失敗したとき、失敗はログに残る（握りつぶさない）", async () => {
      const t = setup();
      const { cookie } = await t.login();
      const spy = vi.spyOn(t.repo, "recordPasskeyNotified").mockRejectedValue(new Error("db down"));
      const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await t.register(cookie);
        await vi.waitFor(() => expect(errorLog).toHaveBeenCalled());
      } finally {
        spy.mockRestore();
        errorLog.mockRestore();
      }
    });
  });
});
