// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { AnyRouter } from "@trpc/server"

vi.mock("@/infrastructure/auth/server", () => ({ getAuth: vi.fn() }))
// 入力を取らない手続きは処理まで進むので、DB につながらないようにする（使うと失敗する）
vi.mock("@/infrastructure/db/drizzle/client", () => ({ db: {} }))

import { appRouter } from "../index"
import { protectedProcedure, publicProcedure, router } from "../../server"
import { policies } from "@/infrastructure/rate-limit/policies"
import { z } from "@/shared/schemas/z"

/**
 * 全部の手続きの守りの一覧（#388）。手続きを足す・守りを変えるときは、ここも直す（直さないと落ちる）。
 * 宣言と比べるのではなく、実際に呼んで、どこで断られるか・どの回数を使うかを見て比べる
 *
 * - access: "public"（ログインなしで呼べる）・"login"・"fresh"（直近 10 分以内のログインが要る）
 * - expectedUser: 入力の expectedUserId。"optional"（省略できる）・"required"・null（受けない）。
 *   いちばん上にないものは、場所を付ける
 * - limit: 入力の検証の前に数える回数の制限（policies の名前と、数える単位）
 *
 * 処理の中で数えるものは、この表には出ない。確かめているテスト:
 * - e2ee.addWrap・replaceRecovery（authKey を確かめた後）: e2ee.router.db.test.ts
 * - accountDeletion.request（内容を確かめた後）: accountDeletion.router.db.test.ts
 * - emailChange.start（60 秒の間隔を確かめた後）: emailChange.router.db.test.ts・emailChange.router.test.ts
 * - mcpTokens.issue（authKey を確かめた後）: mcpTokens.router.db.test.ts
 * - groupAgents.setDelete（許すときだけ）: groupAgents.router.db.test.ts
 * - identity.joinByInviteCode の利用者ごとの試行: identity.router.test.ts
 */
type Guards = [access: "public" | "login" | "fresh", expectedUser: string | null, limit: string | null]

const GUARDS: Record<string, Guards> = {
  "identity.updateProfile": ["login", null, null],
  "identity.getGroups": ["login", null, null],
  "identity.createGroup": ["login", "optional (encryption)", null],
  "identity.updateGroup": ["login", null, null],
  "identity.deleteGroup": ["login", null, null],
  "identity.regenerateInviteCode": ["login", null, null],
  "identity.setInviteEnabled": ["login", null, null],
  "identity.getGroupMembers": ["login", null, null],
  "identity.joinByInviteCode": ["login", null, "joinByInviteCode/ip"],
  "identity.removeMember": ["login", null, null],

  "catalog.getTags": ["login", null, null],

  "sync.push": ["login", "optional", "syncPush/user"],
  "sync.pull": ["login", "optional", null],
  "sync.merge": ["login", "optional", "syncMerge/user"],

  "e2ee.getKeySet": ["login", "optional", null],
  "e2ee.setup": ["login", "optional", "e2eeSetup/user"],
  "e2ee.addWrap": ["login", "optional", null],
  "e2ee.replaceRecovery": ["login", "optional", null],
  "e2ee.deleteWrap": ["login", "optional", null],
  "e2ee.startEncryption": ["login", "optional", null],
  "e2ee.pendingRows": ["login", "optional", "e2eeMigration/user"],
  "e2ee.reencrypt": ["login", "optional", "e2eeMigration/user"],
  "e2ee.completeMigration": ["login", "optional", "e2eeMigration/user"],
  "e2ee.requestReset": ["fresh", "optional", "e2eeReset/user"],
  // 取り消しは、他人に枠を使い切られて止められないように、回数で止めない
  "e2ee.cancelReset": ["login", "optional", null],
  "e2ee.executeReset": ["fresh", "optional", "e2eeReset/user"],

  "groupKeys.registerIdentity": ["login", "optional", "e2eeGroupKeys/user"],
  "groupKeys.getState": ["login", "optional", null],
  "groupKeys.listMyWraps": ["login", "optional", null],
  "groupKeys.start": ["login", "optional", "e2eeGroupKeys/user"],
  "groupKeys.pendingRows": ["login", "optional", "e2eeMigration/user"],
  "groupKeys.reencrypt": ["login", "optional", "e2eeMigration/user"],
  "groupKeys.complete": ["login", "optional", "e2eeMigration/user"],
  "groupKeys.rotate": ["login", "optional", "e2eeGroupKeys/user"],
  "groupKeys.saveSelfWrap": ["login", "optional", "e2eeGroupKeys/user"],
  "groupKeys.rewrapAfterReset": ["login", "optional", "e2eeGroupKeys/user"],

  "groupInvites.invite": ["login", "optional", "groupInvite/user"],
  "groupInvites.list": ["login", "optional", null],
  "groupInvites.cancel": ["login", "optional", "e2eeGroupKeys/user"],
  "groupInvites.listReceived": ["login", "optional", null],
  "groupInvites.requestJoin": ["login", "optional", "e2eeGroupKeys/user"],
  "groupInvites.decline": ["login", "optional", "e2eeGroupKeys/user"],
  "groupInvites.requestRekey": ["login", "optional", "e2eeGroupKeys/user"],
  "groupInvites.listRequests": ["login", "optional", null],
  "groupInvites.approve": ["login", "optional", "e2eeGroupKeys/user"],
  "groupInvites.reject": ["login", "optional", "e2eeGroupKeys/user"],
  "groupInvites.createQr": ["login", "optional", "e2eeGroupKeys/user"],
  "groupInvites.closeQr": ["login", "optional", "e2eeGroupKeys/user"],
  "groupInvites.openQr": ["login", "optional", "groupQr/ip"],
  "groupInvites.joinByQr": ["login", "optional", "groupQr/ip"],

  "groupAgents.get": ["login", "optional", null],
  "groupAgents.enable": ["login", "optional", "e2eeGroupKeys/user"],
  "groupAgents.allow": ["login", "optional", "e2eeGroupKeys/user"],
  // 止める側（オフと、削除の許しを消す）は、いつでもできるように、回数で止めない
  "groupAgents.disable": ["login", "optional", null],
  "groupAgents.setDelete": ["login", "optional, optional", null],

  "accountDeletion.preview": ["login", null, null],
  "accountDeletion.status": ["login", null, null],
  "accountDeletion.request": ["fresh", "required", null],
  "accountDeletion.cancel": ["login", "required", null],
  "accountDeletion.groupNotice": ["login", null, null],

  "emailChange.start": ["fresh", "required", null],
  "emailChange.confirm": ["login", "required", null],

  "notifications.list": ["login", "optional", null],
  "notifications.markRead": ["login", "required", null],
  "notifications.pushConfig": ["login", null, null],
  "notifications.registerPush": ["login", "required", "pushRegister/user"],
  // 前の利用者の登録を今の利用者が消すので、利用者を照合しない
  "notifications.releasePush": ["login", null, null],

  "mcpTokens.issue": ["login", "optional", null],
  "mcpTokens.list": ["login", "optional", null],
  // 取り消しは、止める側を止めないように、回数で止めない
  "mcpTokens.revoke": ["login", "optional", null],
  "mcpTokens.revokeAll": ["login", "optional", null],
}

const ME = "user-1"
const IP = "203.0.113.9"
/** どの手続きの入力の検証も通らない値。守りを抜けると BAD_REQUEST になる */
const INVALID = 0

type Refusal = { code: string; message: string } | null
type Call = (input: unknown) => Promise<unknown>

/** 名前で手続きを呼び、断られ方を返す（断られなければ null） */
async function refusal(target: AnyRouter, path: string, ctx: object, input: unknown): Promise<Refusal> {
  let current: unknown = target.createCaller(ctx)
  for (const key of path.split(".")) current = (current as Record<string, unknown>)[key]
  return (current as Call)(input).then(
    () => null,
    ({ code, message }: { code: string; message: string }) => ({ code, message })
  )
}

/** 使った回数の制限（policies の名前と、数えた単位） */
let counted: string[] = []

type JsonSchema = { properties?: Record<string, JsonSchema>; required?: string[] } & Record<string, unknown>

/** 入力のスキーマの中の、expectedUserId の場所と、省略できるか。配列や合併の中も探す */
function findExpectedUser(schema: unknown, at: string[] = []): { at: string[]; required: boolean }[] {
  if (typeof schema !== "object" || schema === null) return []
  if (Array.isArray(schema)) return schema.flatMap((part) => findExpectedUser(part, at))
  const { properties = {}, required = [], ...rest } = schema as JsonSchema
  return [
    ...("expectedUserId" in properties ? [{ at, required: required.includes("expectedUserId") }] : []),
    ...Object.entries(properties).flatMap(([key, value]) => findExpectedUser(value, [...at, key])),
    ...Object.values(rest).flatMap((value) => findExpectedUser(value, at)),
  ]
}

function expectedUsersOf(target: AnyRouter, path: string) {
  const procedure = target._def.procedures[path] as unknown as { _def: { inputs: z.ZodType[] } }
  return procedure._def.inputs.flatMap((input) =>
    findExpectedUser(z.toJSONSchema(input, { io: "input", unrepresentable: "any" }))
  )
}

/** 手続きを実際に呼んで、効いている守りを調べる */
async function observe(target: AnyRouter, path: string): Promise<Guards> {
  const anonymous = await refusal(target, path, { clientIp: IP }, INVALID)
  const stale = await refusal(target, path, { userId: ME, clientIp: IP }, INVALID)
  counted = []
  await refusal(target, path, { userId: ME, clientIp: IP, sessionCreatedAt: new Date() }, INVALID)
  const access =
    anonymous?.code !== "UNAUTHORIZED" ? "public" : stale?.message === "SESSION_NOT_FRESH" ? "fresh" : "login"
  const expected = expectedUsersOf(target, path).map(
    ({ at, required }) => (required ? "required" : "optional") + (at.length ? ` (${at.join(".")})` : "")
  )
  return [access, expected.join(", ") || null, counted.join(", ") || null]
}

beforeEach(() => {
  counted = []
  vi.spyOn(console, "error").mockImplementation(() => {})
  for (const [name, limiter] of Object.entries(policies)) {
    vi.spyOn(limiter, "check").mockImplementation(async (id) => {
      counted.push(`${name}/${id === ME ? "user" : id === IP ? "ip" : id}`)
      return { ok: true, retryAfterSec: 1 }
    })
  }
})
afterEach(() => vi.restoreAllMocks())

const paths = Object.keys(appRouter._def.procedures)

describe("全部の手続きの守り（#388）", () => {
  it("一覧と、実際の手続きがそろっている", () => {
    expect(paths.toSorted()).toEqual(Object.keys(GUARDS).toSorted())
  })

  it.each(paths)("%s の守りは一覧のとおり", async (path) => {
    expect(await observe(appRouter, path)).toEqual(GUARDS[path])
  })

  it.each(paths.filter((path) => GUARDS[path]?.[0] !== "public"))(
    "%s はログインしていなければ、回数も数えずに断る",
    async (path) => {
      for (const ctx of [{}, { userId: undefined, clientIp: IP }, { userId: "", sessionCreatedAt: new Date() }]) {
        expect(await refusal(appRouter, path, ctx, undefined)).toEqual({ code: "UNAUTHORIZED", message: "ログインが必要です" })
      }
      expect(counted).toEqual([])
    }
  )

  it.each(paths.filter((path) => GUARDS[path]?.[1]))("%s は、違う expectedUserId を断る", async (path) => {
    const places = expectedUsersOf(appRouter, path)
    expect(places).not.toEqual([])
    for (const { at } of places) {
      const input = at.reduceRight<object>((inner, key) => ({ [key]: inner }), { expectedUserId: "user-2" })
      const ctx = { userId: ME, clientIp: IP, sessionCreatedAt: new Date() }
      expect(await refusal(appRouter, path, ctx, input)).toEqual({ code: "UNAUTHORIZED", message: "SESSION_USER_CHANGED" })
    }
    expect(counted).toEqual([])
  })

  it.each(paths.filter((path) => GUARDS[path]?.[2]))("%s は、回数を超えたら断る", async (path) => {
    for (const limiter of Object.values(policies)) {
      vi.mocked(limiter.check).mockResolvedValue({ ok: false, retryAfterSec: 1 })
    }
    const ctx = { userId: ME, clientIp: IP, sessionCreatedAt: new Date() }
    expect(await refusal(appRouter, path, ctx, INVALID)).toMatchObject({ code: "TOO_MANY_REQUESTS" })
  })

  it("守りのない手続きや、深い場所の expectedUserId を見つけられる", async () => {
    const sample = router({
      open: publicProcedure.mutation(() => "ok"),
      deep: protectedProcedure
        .input(z.object({ rows: z.array(z.union([z.string(), z.object({ expectedUserId: z.string() })])) }))
        .mutation(() => "ok"),
    })
    expect(await observe(sample, "open")).toEqual(["public", null, null])
    expect(await observe(sample, "deep")).toEqual(["login", "required (rows)", null])
  })
})
