// @vitest-environment node
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { policies, resetRateLimiters } from "@/infrastructure/rate-limit/policies"
import type { SealedValue } from "@/modules/e2ee/domain/crypto"
import type { Notice } from "@/modules/notifications/domain/notificationKinds"
import { createE2eeFixture } from "@/test/e2eeDb"
import { createEncryptedGroups } from "@/test/encryptedGroupDb"
import { applicant } from "@/test/groupKeyDevice"
import { createNotices } from "@/test/noticesDb"
import { createPushDevice, createVapidEnv, type PushDevice } from "@/test/pushDevice"

/**
 * プッシュの登録と送信（#376 の 3.1〜3.3）を実 DB で確かめる。配信元への要求は差し替える
 *
 * DB_TEST_URL があるときだけ流す（なければスキップ）。流し方: npm run test:db
 */
const TEST_DB_URL = process.env.DB_TEST_URL

if (TEST_DB_URL && !["localhost", "127.0.0.1"].includes(new URL(TEST_DB_URL).hostname)) {
  throw new Error("DB_TEST_URL は localhost / 127.0.0.1 の DB だけ指定できます")
}

/** 応答の後に流す処理。テストで、応答の後まで待たせてから流す */
const afterResponse = vi.hoisted(() => [] as (() => Promise<unknown>)[])
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (task: () => Promise<unknown>) => void afterResponse.push(task),
}))
/** VERCEL_ENV を変えて確かめるので、Vercel で要る認証の環境変数は求めない */
vi.mock("@/infrastructure/auth/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/infrastructure/auth/env")>()),
  resolveAuthEnv: () => ({ otpEventHmacKey: "test-otp-event-hmac-key-0123456789abcdef" }),
}))
vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))
vi.mock("@/infrastructure/auth/groupInviteMail", () => ({ sendGroupInviteMail: async () => "sent" }))

const ENVIRONMENT = "test-push"
const DAY = 24 * 60 * 60 * 1000
const ok = async () => new Response(null, { status: 201 })

describe.skipIf(!TEST_DB_URL)("プッシュ（実 DB）", () => {
  let db: typeof import("@/infrastructure/db/drizzle/client").db
  let schema: typeof import("@/infrastructure/db/drizzle/schema")
  let drizzle: typeof import("drizzle-orm")
  let router: typeof import("../notifications").notificationsRouter
  let invites: typeof import("../groupInvites").groupInvitesRouter
  let runWithNotices: typeof import("@/modules/notifications/infrastructure/runWithNotices").runWithNotices
  let deletions: ReturnType<typeof import("@/test/accountDeletionDb").createAccountDeletions>
  let fixture: ReturnType<typeof createE2eeFixture>
  let encrypted: ReturnType<typeof createEncryptedGroups>
  let notices: ReturnType<typeof createNotices>
  const fetchMock = vi.fn<(url: URL, init: RequestInit) => Promise<Response>>()
  let logged: string[]

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    db = (await import("@/infrastructure/db/drizzle/client")).db
    schema = await import("@/infrastructure/db/drizzle/schema")
    drizzle = await import("drizzle-orm")
    router = (await import("../notifications")).notificationsRouter
    invites = (await import("../groupInvites")).groupInvitesRouter
    runWithNotices = (await import("@/modules/notifications/infrastructure/runWithNotices")).runWithNotices
    deletions = (await import("@/test/accountDeletionDb")).createAccountDeletions(db, ENVIRONMENT)
    fixture = createE2eeFixture(db)
    encrypted = createEncryptedGroups(db, fixture)
    notices = createNotices(db)
  })
  beforeEach(() => {
    vi.stubEnv("VERCEL_ENV", ENVIRONMENT)
    for (const [name, value] of Object.entries(createVapidEnv())) vi.stubEnv(name, value)
    fetchMock.mockReset().mockImplementation(ok)
    vi.stubGlobal("fetch", fetchMock)
    logged = []
    vi.spyOn(console, "error").mockImplementation((...args) => void logged.push(args.map(String).join(" ")))
    afterResponse.length = 0
    resetRateLimiters()
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })
  afterAll(async () => {
    await fixture?.cleanup()
  })

  async function session(userId: string, expiresAt = new Date(Date.now() + DAY)): Promise<string> {
    const id = crypto.randomUUID()
    await db.insert(schema.authSessions).values({ id, userId, expiresAt, token: crypto.randomUUID() })
    return id
  }

  const caller = (userId: string, sessionId?: string) => router.createCaller({ userId, sessionId } as never)
  const register = (userId: string, sessionId: string | undefined, device: PushDevice, over: object = {}) => {
    const { endpoint, p256dh, auth } = device
    return caller(userId, sessionId).registerPush({ endpoint, p256dh, auth, expectedUserId: userId, ...over })
  }

  /** その人の登録（古い順）。値は復号して返る */
  const registered = (userId: string) =>
    db
      .select(drizzle.getTableColumns(schema.pushSubscriptions))
      .from(schema.pushSubscriptions)
      .innerJoin(schema.authSessions, drizzle.eq(schema.authSessions.id, schema.pushSubscriptions.sessionId))
      .where(drizzle.eq(schema.authSessions.userId, userId))
      .orderBy(schema.pushSubscriptions.registeredAt)

  /** オンにした端末を持つ利用者 */
  async function subscriber(count = 1) {
    const userId = await fixture.user()
    const devices: PushDevice[] = []
    for (let i = 0; i < count; i++) {
      const device = createPushDevice()
      await register(userId, await session(userId), device)
      devices.push(device)
    }
    return { userId, devices, device: devices[0] }
  }

  const notify = (userId: string, notice: Notice) =>
    runWithNotices(db, (_tx, writer) => writer.add([userId], notice, new Date()))
  const runAfterResponse = async () => {
    await Promise.all(afterResponse.splice(0).map((task) => task()))
  }
  const sentTo = () => fetchMock.mock.calls.map(([url]) => url.href)

  describe("登録", () => {
    it("鍵のある環境では公開鍵を渡し、ない環境では null にする", async () => {
      const { userId } = await subscriber()
      expect(await caller(userId).pushConfig()).toEqual({ publicKey: process.env.VAPID_PUBLIC_KEY })
      vi.stubEnv("VAPID_PRIVATE_KEY", "")
      vi.stubEnv("VAPID_PUBLIC_KEY", "")
      expect(await caller(userId).pushConfig()).toEqual({ publicKey: null })
    })

    // Scenario: 送り先は暗号文で保存される
    it("送り先と鍵を s1. の形で保存し、元の値を残さない", async () => {
      const { userId, device } = await subscriber()
      const [row] = await registered(userId)
      expect(row).toMatchObject({ endpoint: device.endpoint, p256dh: device.p256dh, auth: device.auth })
      const raw = await db.execute(drizzle.sql`SELECT * FROM push_subscriptions WHERE id = ${row.id}`)
      const { endpoint, p256dh, auth } = raw[0] as Record<string, string>
      for (const value of [endpoint, p256dh, auth]) expect(value).toMatch(/^s1\./)
      const text = JSON.stringify(raw[0])
      for (const value of [device.endpoint, device.p256dh, device.auth]) expect(text).not.toContain(value)
    })

    // Scenario: 同じ端末をくり返し登録しても 1 件
    it("同じ送り先は 1 件のまま、最後のセッションと鍵に付け替える", async () => {
      const user = await fixture.user()
      const device = createPushDevice()
      await register(user, await session(user), device)
      await register(user, await session(user), device)
      const last = await session(user)
      const { p256dh, auth } = createPushDevice()
      await register(user, last, { ...device, p256dh, auth })
      expect(await registered(user)).toMatchObject([{ sessionId: last, p256dh, auth, environment: ENVIRONMENT }])
    })

    it("前の利用者の端末を登録すると、今の利用者のものになる", async () => {
      const { userId: before, device } = await subscriber()
      const after = await fixture.user()
      await register(after, await session(after), device)
      expect(await registered(before)).toEqual([])
      expect(await registered(after)).toHaveLength(1)
    })

    // Scenario: 11 台目で一番古い登録が消える
    it("11 台目で一番古い登録を消し、ほかの環境とほかの人の登録は数えない", async () => {
      const { userId, devices } = await subscriber(10)
      const { userId: other } = await subscriber()
      const elsewhere = createPushDevice()
      vi.stubEnv("VERCEL_ENV", "test-push-elsewhere")
      await register(userId, await session(userId), elsewhere)
      vi.stubEnv("VERCEL_ENV", ENVIRONMENT)
      const extra = createPushDevice()
      await register(userId, await session(userId), extra)
      const endpoints = (await registered(userId)).map(({ endpoint }) => endpoint)
      expect(endpoints.sort()).toEqual([...devices.slice(1), elsewhere, extra].map(({ endpoint }) => endpoint).sort())
      expect(await registered(other)).toHaveLength(1)
    })

    it("同時に登録しても、10 台を超えない", async () => {
      const { userId } = await subscriber(9)
      const sessions = await Promise.all(Array.from({ length: 4 }, () => session(userId)))
      await Promise.all(sessions.map((id) => register(userId, id, createPushDevice())))
      expect(await registered(userId)).toHaveLength(10)
    })

    // Scenario: 知らないホストや社内のアドレスは断る
    it.each([
      "http://fcm.googleapis.com/x",
      "https://169.254.169.254/",
      "https://fcm.googleapis.com.example.com/x",
      "https://example.com#.push.apple.com/x",
      "https://fcm.googleapis.com:8443/x",
      "https://a@fcm.googleapis.com/x",
    ])("送り先 %s は断り、登録も接続もしない", async (endpoint) => {
      const user = await fixture.user()
      const device = { ...createPushDevice(), endpoint }
      await expect(register(user, await session(user), device)).rejects.toMatchObject({ code: "BAD_REQUEST" })
      expect(await registered(user)).toEqual([])
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it("形の違う鍵・画面の思っている利用者の違い・ログインしていない要求は断る", async () => {
      const [user, other] = [await fixture.user(), await fixture.user()]
      const id = await session(user)
      const device = createPushDevice()
      const badKey = `A${device.p256dh.slice(1)}`
      await expect(register(user, id, device, { p256dh: badKey })).rejects.toMatchObject({ code: "BAD_REQUEST" })
      await expect(register(user, id, device, { expectedUserId: other })).rejects.toMatchObject({ code: "UNAUTHORIZED" })
      await expect(caller(null as never).pushConfig()).rejects.toMatchObject({ code: "UNAUTHORIZED" })
      await expect(caller(null as never).releasePush({ endpoint: device.endpoint })).rejects.toMatchObject({
        code: "UNAUTHORIZED",
      })
      expect(await registered(user)).toEqual([])
    })

    it("セッションがもうない・ほかの人のセッションなら、UNAUTHORIZED にして登録しない", async () => {
      const [user, other] = [await fixture.user(), await fixture.user()]
      const denied = { code: "UNAUTHORIZED" }
      await expect(register(user, crypto.randomUUID(), createPushDevice())).rejects.toMatchObject(denied)
      await expect(register(user, await session(other), createPushDevice())).rejects.toMatchObject(denied)
      await expect(register(user, undefined, createPushDevice())).rejects.toMatchObject(denied)
      expect(await registered(other)).toEqual([])
    })

    it("1 時間に 60 回を超えた登録は断る", async () => {
      const { userId } = await subscriber()
      for (let i = 0; i < 60; i++) await policies.pushRegister.check(userId)
      await expect(register(userId, await session(userId), createPushDevice())).rejects.toMatchObject({
        code: "TOO_MANY_REQUESTS",
      })
    })

    it("解除は、だれの登録でも送り先だけで消し、ほかの端末は残す。なくても成功する", async () => {
      const { userId, devices } = await subscriber(2)
      const other = await fixture.user()
      for (const endpoint of [devices[0].endpoint, devices[0].endpoint, "https://example.com/x"]) {
        await expect(caller(other).releasePush({ endpoint })).resolves.toEqual({ success: true })
      }
      expect((await registered(userId)).map(({ endpoint }) => endpoint)).toEqual([devices[1].endpoint])
    })

    // Scenario: ほかの端末からログアウトさせても届かなくなる
    it("セッションが全部消えると、全部の端末の登録が消える", async () => {
      const { userId } = await subscriber(2)
      const ids = (await registered(userId)).map(({ id }) => id)
      await db.delete(schema.authSessions).where(drizzle.eq(schema.authSessions.userId, userId))
      const left = await db
        .select()
        .from(schema.pushSubscriptions)
        .where(drizzle.inArray(schema.pushSubscriptions.id, ids))
      expect(left).toEqual([])
    })

    // Scenario: 退会した人の登録が消える
    it("退会が実行されると、登録が消える", async () => {
      const { userId } = await subscriber()
      const [{ id }] = await registered(userId)
      await deletions.request(userId)
      expect(await deletions.execute(userId)).toMatchObject({ status: "executed" })
      const left = await db.select().from(schema.pushSubscriptions).where(drizzle.eq(schema.pushSubscriptions.id, id))
      expect(left).toEqual([])
    })
  })

  describe("送信", () => {
    // Scenario: 出来事の後に届く / 送る中身に名前が入らない
    it("参加の申し込みの応答の後に、オーナーの端末へ区分だけを送る", async () => {
      const { devices, groupId } = await encrypted.encrypted(1)
      const [owner, who] = [devices[0], await encrypted.device()]
      const device = createPushDevice()
      await register(owner.userId, await session(owner.userId), device)
      const as = (userId: string) => invites.createCaller({ userId, clientIp: "203.0.113.9" } as never)
      const { id } = await as(owner.userId).invite({ groupId, email: `${who.userId}@example.com` })
      await as(who.userId).requestJoin({ inviteId: id, ...applicant(who) })

      expect(fetchMock).not.toHaveBeenCalled()
      await runAfterResponse()
      expect(sentTo()).toEqual([device.endpoint])
      const init = fetchMock.mock.calls[0][1]
      expect(device.read(init.body as Uint8Array)).toBe('{"v":1,"c":"join_request"}')
      expect(init).toMatchObject({
        method: "POST",
        redirect: "manual",
        headers: { TTL: "86400", Urgency: "high", "Content-Encoding": "aes128gcm" },
      })
      expect((init.headers as Record<string, string>).Authorization).toMatch(/^vapid t=.+, k=.+$/)
    })

    // Scenario: 取り消された出来事は送らない
    it("トランザクションが戻ったら送らない", async () => {
      const { userId } = await subscriber()
      const failed = runWithNotices(db, async (_tx, writer) => {
        await writer.add([userId], { kind: "passkey_added" }, new Date())
        throw new Error("戻す")
      })
      await expect(failed).rejects.toThrow("戻す")
      expect(afterResponse).toHaveLength(0)
      expect(fetchMock).not.toHaveBeenCalled()
    })

    // Scenario: 消えた購読の登録を消す
    it.each([404, 410])("%i を返した登録だけを消し、もう 1 台には届く", async (status) => {
      const { userId, devices } = await subscriber(2)
      fetchMock.mockImplementation(async (url) =>
        url.href === devices[0].endpoint ? new Response(null, { status }) : ok()
      )
      await notify(userId, { kind: "passkey_added" })
      await runAfterResponse()
      expect(sentTo().sort()).toEqual(devices.map(({ endpoint }) => endpoint).sort())
      expect((await registered(userId)).map(({ endpoint }) => endpoint)).toEqual([devices[1].endpoint])
    })

    it("消えた登録を DB から消せなくても、残りの全部の端末に送り、ログに中身を出さない", async () => {
      const { userId, devices } = await subscriber(10)
      const { DrizzlePushSubscriptionRepository } = await import(
        "@/modules/notifications/infrastructure/DrizzlePushSubscriptionRepository"
      )
      vi.spyOn(DrizzlePushSubscriptionRepository.prototype, "deleteById").mockRejectedValue(
        new Error(`delete failed: ${devices[0].endpoint}`)
      )
      fetchMock.mockImplementation(async () => new Response(null, { status: 410 }))
      await notify(userId, { kind: "passkey_added" })
      await expect(runAfterResponse()).resolves.toBeUndefined()
      expect(sentTo().sort()).toEqual(devices.map(({ endpoint }) => endpoint).sort())
      expect(logged.join("\n")).not.toContain("delete failed")
    })

    // Scenario: 転送を追わない / 配信元が落ちていても出来事は成功する
    it.each([
      ["転送", async () => new Response(null, { status: 302, headers: { location: "https://169.254.169.254/" } })],
      ["5xx", async () => new Response("だめ", { status: 503 })],
      ["接続の失敗", async (url: URL) => Promise.reject(new TypeError(`fetch failed: ${url.href}`))],
    ])("%s は失敗として終わり、送り直さず、登録を残し、ログに送り先と利用者を出さない", async (_name, respond) => {
      const { userId, device } = await subscriber()
      fetchMock.mockImplementation(respond)
      await notify(userId, { kind: "passkey_added" })
      await expect(runAfterResponse()).resolves.toBeUndefined()
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(await registered(userId)).toHaveLength(1)
      expect(await notices.kindsOf(userId)).toEqual(["passkey_added"])
      expect(logged).toHaveLength(1)
      expect(logged[0]).toContain("fcm.googleapis.com")
      const secrets = [new URL(device.endpoint).pathname, device.p256dh, device.auth, userId]
      for (const value of secrets) expect(logged[0]).not.toContain(value)
    })

    // Scenario: 配信元が落ちていても出来事は成功する
    it("応答しない配信元は、5 秒の時間切れの合図で打ち切る", async () => {
      const { userId } = await subscriber()
      const timers = new Map<number, AbortController>()
      vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
        const controller = new AbortController()
        timers.set(ms, controller)
        return controller.signal
      })
      fetchMock.mockImplementation(
        (_url, { signal }) =>
          new Promise((_resolve, reject) => {
            signal!.addEventListener("abort", () => reject(signal!.reason))
            timers.get(5000)!.abort(new DOMException("時間切れ", "TimeoutError"))
          })
      )
      await notify(userId, { kind: "passkey_added" })
      await runAfterResponse()
      expect([...timers.keys()].sort()).toEqual([20000, 5000])
      expect(logged).toEqual([expect.stringContaining("fcm.googleapis.com")])
    })

    // Scenario: 期限の切れたセッションの端末に送らない
    it("期限の切れたセッションの端末には送らない", async () => {
      const user = await fixture.user()
      await register(user, await session(user, new Date(Date.now() - 1000)), createPushDevice())
      await notify(user, { kind: "passkey_added" })
      await runAfterResponse()
      expect(await registered(user)).toHaveLength(1)
      expect(fetchMock).not.toHaveBeenCalled()
    })

    // Scenario: 写しの DB に入った本番の登録に送らない
    it("ほかの環境で登録された端末には送らず、お知らせの行はできる", async () => {
      const { userId } = await subscriber()
      vi.stubEnv("VERCEL_ENV", "test-push-elsewhere")
      await notify(userId, { kind: "passkey_added" })
      await runAfterResponse()
      expect(fetchMock).not.toHaveBeenCalled()
      expect(await notices.kindsOf(userId)).toEqual(["passkey_added"])
    })

    // Scenario: 鍵がなければお知らせだけが動く / 対になっていない鍵では送らない
    it.each([
      ["鍵がない", { VAPID_PUBLIC_KEY: "", VAPID_PRIVATE_KEY: "" }, 0],
      ["対になっていない", { VAPID_PRIVATE_KEY: createVapidEnv().VAPID_PRIVATE_KEY }, 1],
    ])("%s環境では、お知らせだけができて送らない", async (_name, env, errors) => {
      const { userId } = await subscriber()
      for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
      await notify(userId, { kind: "passkey_added" })
      await runAfterResponse()
      expect(fetchMock).not.toHaveBeenCalled()
      expect(await notices.kindsOf(userId)).toEqual(["passkey_added"])
      expect(logged).toHaveLength(errors)
      await expect(register(userId, await session(userId), createPushDevice())).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
      })
    })

    it("読めない登録と、許していない送り先の登録は飛ばして、ほかの端末に送る", async () => {
      const { userId, devices } = await subscriber(3)
      const [unreadable, internal] = await registered(userId)
      await db.execute(drizzle.sql`UPDATE push_subscriptions SET auth = 's1.broken' WHERE id = ${unreadable.id}`)
      await db
        .update(schema.pushSubscriptions)
        .set({ endpoint: "https://169.254.169.254/" })
        .where(drizzle.eq(schema.pushSubscriptions.id, internal.id))
      await notify(userId, { kind: "passkey_added" })
      await runAfterResponse()
      expect(sentTo()).toEqual([devices[2].endpoint])
    })

    // Scenario: 申し込みをくり返しても続けて鳴らない
    it("同じグループの同じ種類は 6 時間に 1 回だけ送り、別のグループと別の種類は送る", async () => {
      const { userId } = await subscriber()
      const [first, second] = [crypto.randomUUID(), crypto.randomUUID()]
      for (let i = 0; i < 5; i++) {
        await notify(userId, { kind: "group_removed", groupId: first })
        await runAfterResponse()
      }
      expect(fetchMock).toHaveBeenCalledTimes(1)
      await notify(userId, { kind: "group_removed", groupId: second })
      await runAfterResponse()
      await notify(userId, { kind: "group_deleted", groupId: first })
      await runAfterResponse()
      expect(fetchMock).toHaveBeenCalledTimes(3)
    })

    // Scenario: 他人の出来事で安全のお知らせは止まらない
    it("グループの 1 日 20 回を使い切っても、安全のお知らせは別の 20 回まで送る", async () => {
      const { userId } = await subscriber()
      const push = async (notice: Notice) => {
        await notify(userId, notice)
        await runAfterResponse()
      }
      for (let i = 0; i < 22; i++) await push({ kind: "group_removed", groupId: crypto.randomUUID() })
      expect(fetchMock).toHaveBeenCalledTimes(20)
      for (let i = 0; i < 22; i++) await push({ kind: "passkey_added" })
      expect(fetchMock).toHaveBeenCalledTimes(40)
    })

    describe("外部のエージェントの操作（#433）", () => {
      // 時計を進めて、1 時間ごとの上限が明けるのを確かめる
      const START = Date.now()
      const HOUR = 60 * 60 * 1000
      beforeEach(() => {
        vi.useFakeTimers({ toFake: ["Date"], now: START })
      })
      afterEach(() => {
        vi.useRealTimers()
      })
      const pusher = (userId: string) => async (notice: Notice) => {
        await notify(userId, notice)
        await runAfterResponse()
      }
      /** 届いた中身（古い順） */
      const received = (device: PushDevice) =>
        fetchMock.mock.calls.map(([, init]) => JSON.parse(device.read(Buffer.from(init.body as Uint8Array))))

      // Scenario: 追加がすぐ届く
      it("最初の追加はすぐ届き、中身は区分だけで、件数は入らない", async () => {
        const { userId, device } = await subscriber()
        await pusher(userId)({ kind: "mcp_items_added", itemCount: 12 })
        expect(received(device)).toEqual([{ v: 1, c: "agent" }])
      })

      // Scenario: エージェントが続けて書いても 1 回だけ鳴る
      it("追加・変更・リスト作成を合わせて 1 時間に 1 回だけ鳴り、お知らせには全部の件数が残る", async () => {
        const { userId } = await subscriber()
        const push = pusher(userId)
        const kinds = ["mcp_items_added", "mcp_items_updated", "mcp_list_created"] as const
        for (let i = 0; i < 5; i++) {
          for (const kind of kinds) await push({ kind, itemCount: 2 })
        }
        expect(fetchMock).toHaveBeenCalledTimes(1)
        const rows = await notices.of(userId)
        expect(rows.map(({ kind, itemCount }) => [kind, itemCount]).sort()).toEqual(kinds.map((kind) => [kind, 10]).sort())

        vi.setSystemTime(START + HOUR)
        await push({ kind: "mcp_items_updated", itemCount: 1 })
        expect(fetchMock).toHaveBeenCalledTimes(2)
      })

      // Scenario: 追加の直後の削除も鳴る
      it("追加の直後の削除も、別の区分で 1 回鳴り、くり返しても増えない", async () => {
        const { userId, device } = await subscriber()
        const push = pusher(userId)
        await push({ kind: "mcp_items_added", itemCount: 1 })
        for (let i = 0; i < 3; i++) await push({ kind: "mcp_items_deleted", itemCount: 1 })
        expect(received(device)).toEqual([
          { v: 1, c: "agent" },
          { v: 1, c: "safety" },
        ])
      })

      // Scenario: グループの商品の削除は安全の通知として届かない
      it("グループの商品の操作は、削除も agent の区分で届き、中身に人も名前も件数も入らない", async () => {
        const { userId, device } = await subscriber()
        const push = pusher(userId)
        const by = { userId: crypto.randomUUID(), itemCount: 2 }
        const groupId = crypto.randomUUID()
        const deleted = { id: "id-1", value: "e1.gx.y" as SealedValue, count: 2 }
        await push({ kind: "group_agent_items_deleted", groupId, by: { ...by, deleted } })
        await push({ kind: "group_agent_items_added", groupId, by })
        expect(received(device)).toEqual([
          { v: 1, c: "agent" },
          { v: 1, c: "agent" },
        ])
      })

      it("個人の分と、別のグループの分を合わせて、追加などと削除で 1 時間に 1 回ずつだけ鳴る", async () => {
        const { userId } = await subscriber()
        const push = pusher(userId)
        const by = { userId: crypto.randomUUID(), itemCount: 1 }
        await push({ kind: "mcp_items_deleted", itemCount: 1 })
        await push({ kind: "mcp_items_added", itemCount: 1 })
        expect(fetchMock).toHaveBeenCalledTimes(2)
        for (let i = 0; i < 2; i++) {
          const groupId = crypto.randomUUID()
          await push({ kind: "group_agent_items_deleted", groupId, by })
          await push({ kind: "group_agent_items_added", groupId, by })
          await push({ kind: "group_agent_items_updated", groupId, by })
        }
        expect(fetchMock).toHaveBeenCalledTimes(2)
        // 鳴らなくても、お知らせは残る
        expect(await notices.of(userId)).toHaveLength(8)
      })

      // Scenario: エージェントの操作で安全のお知らせは止まらない
      it("1 時間ごとに 24 回、消して足しても、その後のパスキーの追加は届く", async () => {
        const { userId } = await subscriber()
        const push = pusher(userId)
        for (let hour = 0; hour < 24; hour++) {
          vi.setSystemTime(START + hour * HOUR)
          await push({ kind: "mcp_items_deleted", itemCount: 1 })
          await push({ kind: "mcp_items_added", itemCount: 1 })
        }
        expect(fetchMock).toHaveBeenCalledTimes(48)
        await push({ kind: "passkey_added" })
        expect(fetchMock).toHaveBeenCalledTimes(49)
      })
    })

    it("1 回の出来事で同じ区分のお知らせが重なっても、1 台に 1 回だけ送る", async () => {
      const { userId } = await subscriber()
      await runWithNotices(db, async (_tx, writer) => {
        await writer.add([userId], { kind: "passkey_added" }, new Date())
        await writer.add([userId], { kind: "key_passkey_added" }, new Date())
      })
      await runAfterResponse()
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })
  })

  describe("一覧の利用者の確かめ", () => {
    it("画面の思っている利用者が違えば断り、渡さない前の版の画面には返す", async () => {
      const [user, other] = [await fixture.user(), await fixture.user()]
      await expect(caller(user).list({ expectedUserId: other })).rejects.toMatchObject({ code: "UNAUTHORIZED" })
      for (const input of [undefined, {}, { expectedUserId: user }]) {
        expect(await caller(user).list(input)).toEqual({ notices: [], unreadCount: 0 })
      }
    })
  })
})
