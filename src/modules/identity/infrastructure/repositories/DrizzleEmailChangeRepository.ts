import { randomInt, randomUUID, timingSafeEqual } from "node:crypto"
import { and, eq, gt, ne } from "drizzle-orm"
import { emailLookupHash } from "@/infrastructure/crypto/emailLookup"
import type { DrizzleDB } from "@/infrastructure/db/drizzle/client"
import { authSessions, authVerifications, emailChanges, users } from "@/infrastructure/db/drizzle/schema"
import { DepartedUserError, isUniqueViolation } from "@/infrastructure/db/errors"
import type { DbTransaction } from "@/infrastructure/db/ownership"
import { clearInvitesToUser } from "@/modules/e2ee/infrastructure/DrizzleGroupInviteRepository"
import { runWithNotices } from "@/modules/notifications/infrastructure/runWithNotices"
import { EMAIL_CHANGE_ERRORS, type EmailChangeErrorCode } from "@/shared/schemas/emailChange"
import { z } from "@/shared/schemas/z"
import { EmailChangeError } from "../../domain/errors"
import { canIssueCode, EMAIL_CHANGE_POLICY, isCodeUsable } from "../../domain/services/emailChangePolicy"

/** auth_verifications.value（暗号文の列）に JSON で置く中身 */
const storedCodeSchema = z.object({ codeHash: z.string(), attempts: z.number().int().min(0), sessionId: z.string() })
type StoredCode = z.infer<typeof storedCodeSchema>

export interface EmailChangeCodeInput {
  userId: string
  newEmail: string
  code: string
}

export interface EmailChangeRepositoryDeps {
  /** auth_verifications.identifier の値を作る */
  identifiers: { signIn: (email: string) => string; emailChange: (userId: string) => string }
  /** コードの HMAC。利用者と新しいアドレスにも結び付ける */
  hashCode: (input: EmailChangeCodeInput) => string
}

/** ログイン中の本人。sessionId は今のセッション */
interface Requester {
  userId: string
  sessionId: string
}

type ConfirmOutcome = { previousEmail: string } | { rejected: EmailChangeErrorCode }

/**
 * ログイン用のメールアドレスの変更（#462 の design D2〜D4・D6・D7）。
 * 引数のアドレスは正規化済み（emailSchema）のもの。
 * ロックは、退会の実行と同じ「本人の users → 招待 → 申し込み」の順に取る
 */
export class DrizzleEmailChangeRepository {
  constructor(
    private readonly db: DrizzleDB,
    private readonly deps: EmailChangeRepositoryDeps
  ) {}

  /**
   * コードを作り、前のコードと入れ替える。送るコードを返す（送らないときは null。呼ぶ側は同じ応答にする）。
   * 新しいアドレスが使われているかは調べない。
   * @param checkLimits 回数を数える。"silent" なら、だれにも送らないコードで同じように入れ替える。例外なら何も変えない
   */
  async begin(
    { userId, sessionId, newEmail }: Requester & { newEmail: string },
    { now, checkLimits }: { now: Date; checkLimits: () => Promise<"send" | "silent"> }
  ): Promise<string | null> {
    return this.db.transaction(async (tx) => {
      const user = await lockRequester(tx, { userId, sessionId }, now)
      if (user.emailHash === requireLookupHash(newEmail)) throw new EmailChangeError(EMAIL_CHANGE_ERRORS.same)

      const identifier = this.deps.identifiers.emailChange(userId)
      const [last] = await tx
        .select({ createdAt: authVerifications.createdAt })
        .from(authVerifications)
        .where(eq(authVerifications.identifier, identifier))
      if (!canIssueCode(last?.createdAt ?? null, now)) throw new EmailChangeError(EMAIL_CHANGE_ERRORS.tooSoon)

      const delivery = await checkLimits()
      const code = randomInt(1_000_000).toString().padStart(6, "0")
      const value: StoredCode = { codeHash: this.deps.hashCode({ userId, newEmail, code }), attempts: 0, sessionId }
      await tx.delete(authVerifications).where(eq(authVerifications.identifier, identifier))
      await tx.insert(authVerifications).values({
        id: randomUUID(),
        identifier,
        value: JSON.stringify(value),
        expiresAt: new Date(now.getTime() + EMAIL_CHANGE_POLICY.expiresInMs),
        createdAt: now,
        updatedAt: now,
      })
      return delivery === "send" ? code : null
    })
  }

  /** コードを確かめてアドレスを変え、変える前のアドレスを返す。断るときは EmailChangeError */
  async confirm(
    { userId, sessionId, newEmail, code, ip }: Requester & { newEmail: string; code: string; ip: string },
    now: Date
  ): Promise<{ previousEmail: string }> {
    const newEmailHash = requireLookupHash(newEmail)
    const outcome = await runWithNotices(this.db, async (tx, notices): Promise<ConfirmOutcome> => {
      const user = await lockRequester(tx, { userId, sessionId }, now)

      const refusal = await this.consumeCode(tx, { userId, sessionId, newEmail, code }, now)
      if (refusal) return { rejected: refusal }
      if (!(await updateEmail(tx, userId, newEmail, newEmailHash))) return { rejected: EMAIL_CHANGE_ERRORS.inUse }

      await tx
        .delete(authVerifications)
        .where(eq(authVerifications.identifier, this.deps.identifiers.signIn(user.email)))
      await clearInvitesToUser(tx, userId, user.emailHash)
      await tx.delete(authSessions).where(and(eq(authSessions.userId, userId), ne(authSessions.id, sessionId)))
      await tx
        .insert(emailChanges)
        .values({ id: randomUUID(), userId, previousEmailHash: user.emailHash, ip, createdAt: now })
      await notices.add([userId], { kind: "email_changed" }, now)
      return { previousEmail: user.email }
    })
    // 試した回数と使い切ったコードを残すため、断るときもコミットしてから投げる
    if ("rejected" in outcome) throw new EmailChangeError(outcome.rejected)
    return outcome
  }

  /** コードを照合する。合えば行を消して null、合わなければ試した回数を足して断る理由を返す。本人の行のロックの中で呼ぶ */
  private async consumeCode(
    tx: DbTransaction,
    { sessionId, ...input }: Requester & EmailChangeCodeInput,
    now: Date
  ): Promise<EmailChangeErrorCode | null> {
    const [row] = await tx
      .select({ id: authVerifications.id, value: authVerifications.value, expiresAt: authVerifications.expiresAt })
      .from(authVerifications)
      .where(eq(authVerifications.identifier, this.deps.identifiers.emailChange(input.userId)))
    const stored = row && parseStoredCode(row.value)
    if (!stored || !isCodeUsable({ ...stored, expiresAt: row.expiresAt }, sessionId, now)) {
      return EMAIL_CHANGE_ERRORS.expired
    }
    if (!isSameHash(stored.codeHash, this.deps.hashCode(input))) {
      const next: StoredCode = { ...stored, attempts: stored.attempts + 1 }
      await tx
        .update(authVerifications)
        .set({ value: JSON.stringify(next), updatedAt: now })
        .where(eq(authVerifications.id, row.id))
      return EMAIL_CHANGE_ERRORS.invalidCode
    }
    await tx.delete(authVerifications).where(eq(authVerifications.id, row.id))
    return null
  }
}

/**
 * 本人の行をロックする。利用者か今のセッションが、もうなければ（退会の実行・ほかの端末からのログアウトの後）断る。
 * セッションの追加も、外部キーの確かめがこの行を待つので、変更の途中には入らない（FOR NO KEY UPDATE に弱めない）
 */
async function lockRequester(tx: DbTransaction, { userId, sessionId }: Requester, now: Date) {
  const [user] = await tx
    .select({ email: users.email, emailHash: users.emailHash })
    .from(users)
    .where(eq(users.id, userId))
    .for("update")
  if (!user) throw new DepartedUserError()
  const sessions = await tx
    .select({ id: authSessions.id })
    .from(authSessions)
    .where(and(eq(authSessions.id, sessionId), eq(authSessions.userId, userId), gt(authSessions.expiresAt, now)))
  if (sessions.length === 0) throw new DepartedUserError()
  return user
}

/** アドレスを書き換える。別のアカウントで使われていれば、何も変えずに false */
async function updateEmail(tx: DbTransaction, userId: string, email: string, emailHash: string): Promise<boolean> {
  const taken = await tx.select({ id: users.id }).from(users).where(eq(users.emailHash, emailHash))
  if (taken.length > 0) return false
  try {
    // 同時に同じアドレスへ変える・登録する人とは、一意の制約で決まる。savepoint の中で流し、負けてもコードの消費は残す
    await tx.transaction((savepoint) =>
      savepoint.update(users).set({ email, emailHash, emailVerifiedFlag: true }).where(eq(users.id, userId))
    )
    return true
  } catch (error) {
    if (isUniqueViolation(error, "users_email_hash_idx")) return false
    throw error
  }
}

function requireLookupHash(email: string): string {
  const hash = emailLookupHash(email)
  if (hash === null) throw new Error("正規化できないアドレスです")
  return hash
}

function parseStoredCode(value: string): StoredCode | null {
  try {
    return storedCodeSchema.parse(JSON.parse(value))
  } catch {
    return null
  }
}

function isSameHash(a: string, b: string): boolean {
  const [left, right] = [Buffer.from(a), Buffer.from(b)]
  return left.length === right.length && timingSafeEqual(left, right)
}
