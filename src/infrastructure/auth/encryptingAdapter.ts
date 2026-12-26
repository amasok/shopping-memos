import type { BetterAuthOptions, DBAdapter, DBAdapterInstance, Where } from "better-auth/types"
import { registerSchemaCheck, runtimeSchemaCheckFor, schemaCheckFor } from "@better-auth/core/db/internal"
import { emailLookupHash } from "@/infrastructure/crypto/emailLookup"
import { EncryptedValueError } from "@/infrastructure/db/drizzle/encryptedText"

/**
 * Better Auth の DB の adapter を包む層（#297 の design D5b）
 *
 * users.email は暗号文（毎回違う）なので、Better Auth が組み立てる `email = x` の where は一致しない。そこで
 * - user の where に email の等号があれば、先に findUserIdByEmail（HMAC で引く）で ID を引き、`id = <ID>` に置き換える。
 *   見つからなければ、内側を呼ばずに「なし」を返す
 * - email を等号以外（部分一致・IN・OR など）や並びに使う呼び出しは、拾えないので例外にする（黙って 0 件にしない）
 * - user の create・update で email があれば、emailHash（正規化したアドレスの HMAC）を足す
 * - rateLimit の key（IP とパス）は、書き込みと where の等号の両方で HMAC に置き換える（#306 の design D4）。
 *   等号以外や並びに使う呼び出しは、email と同じく例外にする
 * - それ以外のモデル・where はそのまま内側に渡す
 * - session・verification の findMany で復号できない行があれば、暗号化した列を除いて読み直す（findManyReadable）
 *
 * 2026-12 の Better Auth（1.7）で、メールの OTP・パスキー・セッションが email を where の等号にだけ使うことを
 * adapter-calls.db.test.ts で確かめている
 */

export interface EncryptingAdapterDeps {
  /** メールアドレスでユーザーの ID を引く（emailLookup.ts の findUserIdByEmail を DB に結び付けたもの） */
  findUserIdByEmail(email: string): Promise<string | null>
  /** 回数制限のキー（IP とパス）を HMAC にする（keyedHash.ts の rateLimitKey） */
  hashRateLimitKey(key: string): string
}

const USER_MODELS = new Set(["user", "users"])
const RATE_LIMIT_MODELS = new Set(["rateLimit", "rateLimits"])
const RATE_LIMIT_KEY_FIELD = "key"
const EMAIL_FIELD = "email"
const EMAIL_HASH_FIELD = "emailHash"

class UnsupportedEmailQueryError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "UnsupportedEmailQueryError"
  }
}

/** 回数制限のキーを、HMAC に置き換えられない形で使った。値は持たない */
class UnsupportedRateLimitQueryError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "UnsupportedRateLimitQueryError"
  }
}

/** 暗号化した列（session の ipAddress・userAgent、verification の value）を除いた列 */
const PLAIN_FIELDS = new Map<string, string[]>([
  ["session", ["id", "userId", "token", "expiresAt", "createdAt", "updatedAt"]],
  ["verification", ["id", "identifier", "expiresAt", "createdAt", "updatedAt"]],
])

/**
 * 行の一覧を読む。復号できない行が 1 つでもあると全体が失敗するので、そのときは暗号化した列を除いて読み直す。
 * Better Auth は 1.7.31 から、消す前の読み取りの失敗を無視しない。読み直さないと、読めない行が 1 つあるだけで
 * 「すべての端末からログアウト」と、期限切れの検証の掃除（ほかの利用者のログインの途中で走る）が失敗する。
 *
 * 空の一覧にはしない。Better Auth には一覧の行だけを消す API（`/revoke-other-sessions`。今は公開していない）があり、
 * 何も消さずに成功を返してしまう。
 * 並べて読むのはコードの照合（値が要る）なので、読み直さずに失敗させる
 */
async function findManyReadable<T>(inner: DBAdapter, args: Parameters<DBAdapter["findMany"]>[0]): Promise<T[]> {
  try {
    return await inner.findMany<T>(args)
  } catch (error) {
    const plain = PLAIN_FIELDS.get(args.model)
    if (!(error instanceof EncryptedValueError) || !plain || args.sortBy || args.select || args.join) throw error
    return inner.findMany<T>({ ...args, select: plain })
  }
}

const NOT_FOUND = Symbol("not-found")

function hashRateLimitKey(deps: EncryptingAdapterDeps, key: unknown): string {
  if (typeof key !== "string") throw new UnsupportedRateLimitQueryError("rateLimit の key は文字列にしてください")
  return deps.hashRateLimitKey(key)
}

/** rateLimit の where の key を HMAC に置き換える */
function rewriteRateLimitWhere(deps: EncryptingAdapterDeps, where: Where[]): Where[] {
  return where.map((w) => {
    if (w.field !== RATE_LIMIT_KEY_FIELD) return w
    if ((w.operator ?? "eq") !== "eq") {
      throw new UnsupportedRateLimitQueryError("rateLimit の key は等号でだけ探せます")
    }
    return { ...w, value: hashRateLimitKey(deps, w.value) }
  })
}

/** user の where の email を ID に、rateLimit の where の key を HMAC に置き換える。ユーザーが見つからなければ NOT_FOUND */
async function rewriteWhere(
  deps: EncryptingAdapterDeps,
  model: string,
  where: Where[] | undefined
): Promise<Where[] | undefined | typeof NOT_FOUND> {
  if (where && RATE_LIMIT_MODELS.has(model)) return rewriteRateLimitWhere(deps, where)
  if (!where || !USER_MODELS.has(model)) return where
  const emailConds = where.filter((w) => w.field === EMAIL_FIELD)
  if (emailConds.length === 0) return where
  // email は暗号文なので、等号 1 つを AND でつないだものだけ置き換えられる
  if (where.some((w) => w.connector === "OR")) {
    throw new UnsupportedEmailQueryError("ユーザーの email を OR の条件に使えません")
  }
  if (emailConds.length > 1) {
    throw new UnsupportedEmailQueryError("ユーザーの email の条件は 1 つだけにしてください")
  }
  const [cond] = emailConds
  if ((cond.operator ?? "eq") !== "eq" || typeof cond.value !== "string") {
    throw new UnsupportedEmailQueryError("ユーザーの email は等号でだけ探せます")
  }
  const id = await deps.findUserIdByEmail(cond.value)
  if (id === null) return NOT_FOUND
  return where.map((w) => (w === cond ? { field: "id", value: id, operator: "eq" as const } : w))
}

/** user の書き込みで email があれば emailHash を足す。rateLimit の書き込みで key があれば HMAC にする */
function rewriteData<T extends Record<string, unknown>>(deps: EncryptingAdapterDeps, model: string, data: T): T {
  if (RATE_LIMIT_MODELS.has(model) && RATE_LIMIT_KEY_FIELD in data) {
    return { ...data, [RATE_LIMIT_KEY_FIELD]: hashRateLimitKey(deps, data[RATE_LIMIT_KEY_FIELD]) }
  }
  if (!USER_MODELS.has(model) || !(EMAIL_FIELD in data)) return data
  const email = data[EMAIL_FIELD]
  const hash = typeof email === "string" ? emailLookupHash(email) : null
  if (hash === null) {
    throw new UnsupportedEmailQueryError("正規化できないメールアドレスのユーザーは書けません")
  }
  return { ...data, [EMAIL_HASH_FIELD]: hash }
}

function assertSortable(model: string, sortBy: { field: string } | undefined) {
  if (sortBy && USER_MODELS.has(model) && sortBy.field === EMAIL_FIELD) {
    throw new UnsupportedEmailQueryError("ユーザーの email では並べられません")
  }
  if (sortBy && RATE_LIMIT_MODELS.has(model) && sortBy.field === RATE_LIMIT_KEY_FIELD) {
    throw new UnsupportedRateLimitQueryError("rateLimit の key では並べられません")
  }
}

function wrap<A extends DBAdapter>(inner: A, deps: EncryptingAdapterDeps): A {
  const adapter: DBAdapter = {
    ...inner,
    create: async (args) => inner.create({ ...args, data: rewriteData(deps, args.model, args.data) }),
    async findOne(args) {
      const where = await rewriteWhere(deps, args.model, args.where)
      if (where === NOT_FOUND) return null
      return inner.findOne({ ...args, where: where! })
    },
    async findMany(args) {
      assertSortable(args.model, args.sortBy)
      const where = await rewriteWhere(deps, args.model, args.where)
      if (where === NOT_FOUND) return []
      return findManyReadable(inner, { ...args, where })
    },
    async count(args) {
      const where = await rewriteWhere(deps, args.model, args.where)
      if (where === NOT_FOUND) return 0
      return inner.count({ ...args, where })
    },
    async update(args) {
      const where = await rewriteWhere(deps, args.model, args.where)
      if (where === NOT_FOUND) return null
      return inner.update({ ...args, where: where!, update: rewriteData(deps, args.model, args.update) })
    },
    async updateMany(args) {
      const where = await rewriteWhere(deps, args.model, args.where)
      if (where === NOT_FOUND) return 0
      return inner.updateMany({ ...args, where: where!, update: rewriteData(deps, args.model, args.update) })
    },
    async delete(args) {
      const where = await rewriteWhere(deps, args.model, args.where)
      if (where === NOT_FOUND) return
      return inner.delete({ ...args, where: where! })
    },
    async deleteMany(args) {
      const where = await rewriteWhere(deps, args.model, args.where)
      if (where === NOT_FOUND) return 0
      return inner.deleteMany({ ...args, where: where! })
    },
    async consumeOne(args) {
      const where = await rewriteWhere(deps, args.model, args.where)
      if (where === NOT_FOUND) return null
      return inner.consumeOne({ ...args, where: where! })
    },
    async incrementOne(args) {
      const where = await rewriteWhere(deps, args.model, args.where)
      if (where === NOT_FOUND) return null
      const set = args.set ? rewriteData(deps, args.model, args.set) : args.set
      return inner.incrementOne({ ...args, where: where!, set })
    },
    transaction: (callback) => inner.transaction((trx) => callback(wrap(trx as DBAdapter, deps) as typeof trx)),
  }
  return adapter as A
}

/** drizzleAdapter(...) が返すもの（options → adapter）を包む */
export function encryptingAdapter(inner: DBAdapterInstance, deps: EncryptingAdapterDeps): DBAdapterInstance {
  return (options: BetterAuthOptions) => {
    const instance = inner(options)
    const wrapped = wrap(instance, deps)
    // 内側の adapter に結び付いた schema の確かめ（Better Auth が adapter の同一性で引く）を、包んだ adapter にも結び付ける
    const check = schemaCheckFor(instance)
    if (check) registerSchemaCheck(wrapped, check, { runtimeEnabled: runtimeSchemaCheckFor(instance) !== undefined })
    return wrapped
  }
}
