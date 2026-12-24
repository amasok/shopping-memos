import { createHmac, randomUUID } from "node:crypto"
import { and, count, desc, eq, gt, inArray, isNull, lt, lte, sql, type SQL } from "drizzle-orm"
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js"
import { normalizeEmail } from "@/shared/schemas/email"
import * as schema from "@/infrastructure/db/drizzle/schema"
import { otpEvents } from "@/infrastructure/db/drizzle/schema"
import { safeErrorSummary } from "@/infrastructure/logging/safeErrorSummary"
import { findUserIdByEmail } from "@/infrastructure/crypto/emailLookup"
import { createKeyedHasher } from "@/infrastructure/crypto/keyedHash"
import {
  GROUP_INVITE_MAIL_POLICY,
  decideGroupInviteMail,
  type GroupInviteMailDecision,
} from "../domain/services/groupInviteMailPolicy"
import {
  OTP_POLICY,
  decideSend,
  decideVerify,
  shouldAlert,
  shouldNotify,
  type AddressCounts,
  type OtpEventKind,
  type OtpEventRecord,
  type SendDecision,
  type VerifyDecision,
} from "../domain/services/otpAbusePolicy"
import {
  PASSKEY_POLICY,
  decidePasskeyRegistration,
  type PasskeyRegistrationDecision,
} from "../domain/services/passkeyPolicy"

type Db = PostgresJsDatabase<typeof schema>
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0]

const DAY = 24 * 60 * 60 * 1000
/** IP に結びつかない記録（notified・alerted）の ip */
const UNKNOWN_IP_KEY = "unknown"
/**
 * 1 つの「アドレス × IP」の直近 24 時間の記録の読み込みの上限。IP ごとの上限（送信 5 通・照合 10 回でロック）があるので、
 * 通常は数十件。アドレス全体の行は読まない（別の IP の行を積まれても、この IP の locked が読み込みから落ちないように）
 */
const READ_LIMIT_PER_IP = 500
/** 最新の sent の後の attempted（1 つのコードの 3 回の判定用。ロックの中で記録するので 3 件を超えない） */
const READ_LIMIT_ATTEMPTS_ON_CODE = 100

/**
 * 数える記録の期間。now はロックを待つ前の時刻で、サーバーごとの時計もずれるので、先にロックを取った要求の記録が
 * now より後でも数える（上限を同時の要求の分だけ超えないように。#340）
 */
function windowAround(now: Date, windowMs: number): { since: Date; until: Date } {
  return { since: new Date(now.getTime() - windowMs), until: new Date(now.getTime() + windowMs) }
}

/** 保持期間（30 日）を過ぎた記録を消す。消した件数を返す。HMAC の鍵が要らないので、期限の掃除（authRecordPurge）でも使う */
export async function purgeExpiredOtpEvents(db: Db, now: Date): Promise<number> {
  const cutoff = new Date(now.getTime() - OTP_POLICY.retentionMs)
  const deleted = await db
    .delete(otpEvents)
    .where(lt(otpEvents.createdAt, cutoff))
    .returning({ id: otpEvents.id })
  return deleted.length
}

/**
 * otp_events の読み書き（#61 A3a 1.3。design の D2・D4）
 *
 * - アドレスは OTP_EVENT_HMAC_KEY を鍵にした HMAC-SHA256 で持ち、平文は残さない
 * - IP は暗号文（ip）と HMAC（ip_hash）で持ち、絞り込み・回数の計算・policy への引数はすべて ip_hash の値で行う（#306）。
 *   ip は書くだけで読まない（読むと、復号できない行が 1 つあるだけで、そのアドレスの送信と照合が失敗するため）
 * - 判定は、アドレスの advisory lock（トランザクションの間）の中で「読む → otpAbusePolicy で判定 → 進むときだけ記録する」の順に行う。
 *   同じアドレスのリクエストは直列になるので、同時の送信・照合でも数えもれがない
 * - 30 日より古い記録は、送信の記録のついでに、プロセスごとに 1 日 1 回まとめて消す（定期ジョブを足さない）
 */
export class OtpEventRepository {
  private lastPurgedAt = 0
  /** ip_hash の値 */
  readonly hashIp: (ip: string) => string

  constructor(
    private readonly db: Db,
    private readonly hmacKey: string
  ) {
    if (!hmacKey) throw new Error("OTP_EVENT_HMAC_KEY がありません")
    this.hashIp = createKeyedHasher(hmacKey, "otpEventsIp")
  }

  /**
   * 正規化済みのアドレスの HMAC-SHA256（hex）。
   * 正規化していないアドレスは例外にする（大文字・空白の違いで別のキーになり、上限をすり抜けないように）
   */
  hashEmail(email: string): string {
    if (normalizeEmail(email) !== email) {
      throw new Error("otp_events には正規化したメールアドレスを渡してください")
    }
    return createHmac("sha256", this.hmacKey).update(email).digest("hex")
  }

  /** 送ってよいかを決め、送るなら sent を記録する */
  async guardSend(email: string, ip: string, now: Date = new Date()): Promise<SendDecision> {
    const emailHash = this.hashEmail(email)
    const decision = await this.db.transaction(async (tx) => {
      const events = await this.lockAndRead(tx, emailHash, ip, now)
      const result = decideSend(events, this.hashIp(ip), now)
      if (result.kind === "send") await this.insert(tx, emailHash, ip, "sent", now)
      return result
    })
    await this.purgeExpiredOncePerDay(now)
    return decision
  }

  /** 照合に進めてよいかを決め、進むなら attempted を（10 回目なら locked も）記録する */
  async guardVerify(email: string, ip: string, now: Date = new Date()): Promise<VerifyDecision> {
    const emailHash = this.hashEmail(email)
    return this.db.transaction(async (tx) => {
      const events = await this.lockAndRead(tx, emailHash, ip, now)
      const result = decideVerify(events, this.hashIp(ip), now)
      if (result.kind === "verify") {
        await this.insert(tx, emailHash, ip, "attempted", now)
        if (result.locksAfter) await this.insert(tx, emailHash, ip, "locked", now)
      }
      return result
    })
  }

  /** ログインに成功した（それより前の照合を累積ロックに数えない） */
  async recordUnlocked(email: string, ip: string, now: Date = new Date()): Promise<void> {
    const emailHash = this.hashEmail(email)
    await this.db.transaction(async (tx) => {
      await this.lock(tx, emailHash)
      await this.insert(tx, emailHash, ip, "unlocked", now)
    })
  }

  /** この IP からの、アドレスを問わない直近 24 時間の送信の数（IP ごとの 1 日の上限の判定） */
  async sentFromIpLast24h(ip: string, now: Date = new Date()): Promise<number> {
    const since = new Date(now.getTime() - DAY)
    const [row] = await this.db
      .select({ n: count() })
      .from(otpEvents)
      .where(and(eq(otpEvents.kind, "sent"), this.fromIpCondition(ip), gt(otpEvents.createdAt, since)))
    return row?.n ?? 0
  }

  /**
   * アドレス全体（IP を問わない）の数（A3b のチャレンジの判定）。登録の有無は見ない
   * - sentLast24h: 直近 24 時間の sent（unlocked で区切らない）
   * - failuresSinceUnlockLast24h: 直近 24 時間かつ最後の unlocked の後の attempted
   */
  async addressCounts(email: string, now: Date = new Date()): Promise<AddressCounts> {
    const emailHash = this.hashEmail(email)
    const since = new Date(now.getTime() - OTP_POLICY.windowMs)
    const ofAddress = eq(otpEvents.emailHash, emailHash)
    const [lastUnlocked] = await this.db
      .select({ createdAt: otpEvents.createdAt })
      .from(otpEvents)
      .where(and(ofAddress, eq(otpEvents.kind, "unlocked")))
      .orderBy(desc(otpEvents.createdAt))
      .limit(1)
    const failuresSince = lastUnlocked && lastUnlocked.createdAt > since ? lastUnlocked.createdAt : since
    const [sent] = await this.db
      .select({ n: count() })
      .from(otpEvents)
      .where(and(ofAddress, eq(otpEvents.kind, "sent"), gt(otpEvents.createdAt, since)))
    const [failures] = await this.db
      .select({ n: count() })
      .from(otpEvents)
      .where(and(ofAddress, eq(otpEvents.kind, "attempted"), gt(otpEvents.createdAt, failuresSince)))
    return { sentLast24h: sent?.n ?? 0, failuresSinceUnlockLast24h: failures?.n ?? 0 }
  }

  /**
   * 本人への制限の通知を送るなら notified を記録して true を返す（A3b）。
   * 登録済みのアドレスだけ、直近 24 時間に 1 通まで。アドレスの advisory lock の中で判定するので、同時でも 1 通
   */
  async notifyOnce(email: string, now: Date = new Date()): Promise<boolean> {
    const emailHash = this.hashEmail(email)
    return this.db.transaction(async (tx) => {
      await this.lock(tx, emailHash)
      // users.email は暗号文なので、HMAC（email_hash）で引く（#297 の D5b）
      const userId = await findUserIdByEmail(tx, email)
      const [last] = await tx
        .select({ createdAt: otpEvents.createdAt })
        .from(otpEvents)
        .where(and(eq(otpEvents.emailHash, emailHash), eq(otpEvents.kind, "notified")))
        .orderBy(desc(otpEvents.createdAt))
        .limit(1)
      if (!shouldNotify({ registered: userId !== null, lastNotifiedAt: last?.createdAt, now })) return false
      await this.insert(tx, emailHash, UNKNOWN_IP_KEY, "notified", now)
      return true
    })
  }

  /**
   * 送信数の監視（A3b）。直近 24 時間の送信が 70 通を超え、直近 24 時間に知らせていなければ、alerted を記録して
   * { alert: true } を返す。固定のキーの advisory lock の中で判定するので、同時の送信でも 1 回だけ。
   * 送信はログインのコード（sent）・パスキーの通知（passkey_notified。#61 A5）・グループの招待（group_invite_sent。#300）を
   * 合わせて数える
   */
  async checkAlert(now: Date = new Date()): Promise<{ alert: boolean; sentLast24h: number }> {
    const { since, until } = windowAround(now, OTP_POLICY.windowMs)
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('otp-events:alert', 0))`)
      const [sent] = await tx
        .select({ n: count() })
        .from(otpEvents)
        .where(
          and(
            inArray(otpEvents.kind, ["sent", "passkey_notified", "group_invite_sent"]),
            gt(otpEvents.createdAt, since),
            lte(otpEvents.createdAt, until)
          )
        )
      const sentLast24h = sent?.n ?? 0
      const [last] = await tx
        .select({ createdAt: otpEvents.createdAt })
        .from(otpEvents)
        // 期間より先の行は見ない（本番ではない。テストで時計を進めたときに混ざらないように）
        .where(and(eq(otpEvents.kind, "alerted"), isNull(otpEvents.emailHash), lte(otpEvents.createdAt, until)))
        .orderBy(desc(otpEvents.createdAt))
        .limit(1)
      if (!shouldAlert({ sentLast24h, lastAlertedAt: last?.createdAt, now })) return { alert: false, sentLast24h }
      await this.insert(tx, null, UNKNOWN_IP_KEY, "alerted", now)
      return { alert: true, sentLast24h }
    })
  }

  /**
   * パスキーの登録の回数の上限を確かめるだけ（記録しない。登録のオプションの取得で使う。#61 A5 の D4）
   */
  async checkPasskeyRegistration(email: string, ip: string, now: Date = new Date()): Promise<PasskeyRegistrationDecision> {
    const emailHash = this.hashEmail(email)
    return decidePasskeyRegistration(await this.countPasskeyRegistrations(this.db, emailHash, ip, now))
  }

  /**
   * パスキーの登録の確認を受け付けるかを決め、受け付けるなら passkey_registered を記録する（#61 A5 の D4）。
   * IP の advisory lock → アドレスの advisory lock の順に取る（ほかのメソッドはアドレスの lock だけなので、順が逆になることはない）。
   * 同じユーザー・同じ IP の同時の呼び出しは直列になり、上限を超えない。応答の検証に失敗した呼び出しも数える
   */
  async guardPasskeyRegistration(email: string, ip: string, now: Date = new Date()): Promise<PasskeyRegistrationDecision> {
    const emailHash = this.hashEmail(email)
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`passkey-registration-ip:${this.hashIp(ip)}`}, 0))`)
      await this.lock(tx, emailHash)
      const decision = decidePasskeyRegistration(await this.countPasskeyRegistrations(tx, emailHash, ip, now))
      if (decision.kind === "allow") await this.insert(tx, emailHash, ip, "passkey_registered", now)
      return decision
    })
  }

  /** パスキーの追加・削除の通知を送った（送信数の監視に数える。#61 A5 の D4） */
  async recordPasskeyNotified(email: string, now: Date = new Date()): Promise<void> {
    await this.insert(this.db, this.hashEmail(email), UNKNOWN_IP_KEY, "passkey_notified", now)
  }

  /**
   * グループの招待のメールを送ってよいかを決め、記録する（#300。design-invite.md の「送信の記録」）。
   * 4 つの上限の判定と記録を、固定のキーの同じ advisory lock の中の 1 つのトランザクションで行う（同時の要求が、どれも
   * 上限の手前と数えて送るのを防ぐ）。メールはこの後に送る。
   * 宛先の上限に当たったときも、送る人・IP の回数には数える（応答の違いから、宛先の上限を見分けられないように）
   */
  async guardGroupInvite(
    { inviter, recipient, ip }: { inviter: string; recipient: string; ip: string },
    now: Date = new Date()
  ): Promise<GroupInviteMailDecision> {
    const inviterHash = this.hashEmail(inviter)
    const recipientHash = this.hashEmail(recipient)
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('otp-events:group-invite', 0))`)
      const { since, until } = windowAround(now, GROUP_INVITE_MAIL_POLICY.windowMs)
      const countOf = async (kind: OtpEventKind, condition?: SQL) => {
        const [row] = await tx
          .select({ n: count() })
          .from(otpEvents)
          .where(and(eq(otpEvents.kind, kind), condition, gt(otpEvents.createdAt, since), lte(otpEvents.createdAt, until)))
        return row?.n ?? 0
      }
      const decision = decideGroupInviteMail({
        total: await countOf("group_invite_sent"),
        sender: await countOf("group_invite_requested", eq(otpEvents.emailHash, inviterHash)),
        ip: await countOf("group_invite_requested", this.fromIpCondition(ip)),
        recipient: await countOf("group_invite_sent", eq(otpEvents.emailHash, recipientHash)),
      })
      if (decision === "unavailable") return decision
      await this.insert(tx, inviterHash, ip, "group_invite_requested", now)
      if (decision === "send") await this.insert(tx, recipientHash, UNKNOWN_IP_KEY, "group_invite_sent", now)
      return decision
    })
  }

  private async countPasskeyRegistrations(
    db: Db | Tx,
    emailHash: string,
    ip: string,
    now: Date
  ): Promise<{ userCount: number; ipCount: number }> {
    const { since, until } = windowAround(now, PASSKEY_POLICY.windowMs)
    const registered = and(
      eq(otpEvents.kind, "passkey_registered"),
      gt(otpEvents.createdAt, since),
      lte(otpEvents.createdAt, until)
    )
    const [byUser] = await db
      .select({ n: count() })
      .from(otpEvents)
      .where(and(registered, eq(otpEvents.emailHash, emailHash)))
    const [byIp] = await db
      .select({ n: count() })
      .from(otpEvents)
      .where(and(registered, this.fromIpCondition(ip)))
    return { userCount: byUser?.n ?? 0, ipCount: byIp?.n ?? 0 }
  }

  /** 保持期間（30 日）を過ぎた記録を消す。消した件数を返す */
  async purgeExpired(now: Date = new Date()): Promise<number> {
    return purgeExpiredOtpEvents(this.db, now)
  }

  private async purgeExpiredOncePerDay(now: Date): Promise<void> {
    if (now.getTime() - this.lastPurgedAt < DAY) return
    this.lastPurgedAt = now.getTime()
    try {
      await this.purgeExpired(now)
    } catch (error) {
      // 掃除に失敗しても送信は止めない（次の日にまた試す）
      console.error(`[otp-events] 古い記録の削除に失敗しました: ${safeErrorSummary(error)}`)
    }
  }

  /** この IP の行の条件。ip は暗号文なので比べられない。ip_hash で比べる */
  private fromIpCondition(ip: string): SQL {
    return eq(otpEvents.ipHash, this.hashIp(ip))
  }

  private async lock(tx: Tx, emailHash: string): Promise<void> {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`otp-events:${emailHash}`}, 0))`)
  }

  /**
   * 判定に要る記録だけを読む（otpAbusePolicy が見るのは次の 3 つ）
   * - この IP の直近 24 時間の行（ロック・「アドレス × IP」の送信の数・累積ロックの数）
   * - アドレスの最新の sent と最新の unlocked（再送の間隔・数え直しの区切り）
   * - 最新の sent の後の attempted（1 つのコードの 3 回。IP によらない）
   */
  private async lockAndRead(tx: Tx, emailHash: string, ip: string, now: Date): Promise<OtpEventRecord[]> {
    await this.lock(tx, emailHash)
    const since = new Date(now.getTime() - OTP_POLICY.windowMs)
    const columns = {
      id: otpEvents.id,
      kind: otpEvents.kind,
      ipHash: otpEvents.ipHash,
      createdAt: otpEvents.createdAt,
    }
    const ofAddress = eq(otpEvents.emailHash, emailHash)

    const fromIp = await tx
      .select(columns)
      .from(otpEvents)
      .where(and(ofAddress, this.fromIpCondition(ip), gt(otpEvents.createdAt, since)))
      .orderBy(desc(otpEvents.createdAt))
      .limit(READ_LIMIT_PER_IP)
    const latestOf = async (kind: OtpEventKind) =>
      tx
        .select(columns)
        .from(otpEvents)
        .where(and(ofAddress, eq(otpEvents.kind, kind)))
        .orderBy(desc(otpEvents.createdAt))
        .limit(1)
    const lastSent = await latestOf("sent")
    const lastUnlocked = await latestOf("unlocked")
    const attemptsOnCode = await tx
      .select(columns)
      .from(otpEvents)
      .where(
        and(
          ofAddress,
          eq(otpEvents.kind, "attempted"),
          gt(otpEvents.createdAt, lastSent[0]?.createdAt ?? since)
        )
      )
      .orderBy(desc(otpEvents.createdAt))
      .limit(READ_LIMIT_ATTEMPTS_ON_CODE)

    const byId = new Map<string, OtpEventRecord>()
    for (const r of [...fromIp, ...lastSent, ...lastUnlocked, ...attemptsOnCode]) {
      byId.set(r.id, { kind: r.kind as OtpEventKind, ip: r.ipHash, createdAt: r.createdAt })
    }
    return [...byId.values()]
  }

  /** 記録を書く。ip は列の型が暗号化し、ip_hash をいつも一緒に書く */
  private async insert(
    db: Db | Tx,
    emailHash: string | null,
    ip: string,
    kind: OtpEventKind,
    now: Date
  ): Promise<void> {
    await db
      .insert(otpEvents)
      .values({ id: randomUUID(), emailHash, ip, ipHash: this.hashIp(ip), kind, createdAt: now })
  }
}
