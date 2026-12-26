import { matchesHash } from "@/modules/e2ee/application/services/keySetGuards"
import {
  deriveMcpKek,
  deriveMcpProof,
  deriveMcpRequestKey,
  importAesKey,
  unwrapKeyBytes,
  type Bytes,
  type DataKey,
  type McpRequestKey,
  type ValueKey,
} from "@/modules/e2ee/domain/crypto"
import type { McpTokenRecord, McpTokenRepository } from "../../domain/repositories/McpTokenRepository"
import { LAST_USED_INTERVAL_MS, mcpWrapContext, parseMcpToken } from "../../domain/token"

const BEARER = /^Bearer +([A-Za-z0-9._-]{1,200})$/i

/** どのハッシュとも合わない値。行がないときも、あるときと同じ計算をする */
const NO_HASH = "A".repeat(43)

/** 確かめの済んだトークン。要求の終わりに close する */
export class McpSession {
  constructor(
    private readonly record: McpTokenRecord & { sealedWrap: string },
    private readonly secret: Bytes,
    private readonly openWrap: (sealed: string) => string
  ) {}

  get tokenId(): string {
    return this.record.id
  }

  get userId(): string {
    return this.record.userId
  }

  /** データの鍵の世代 */
  get keyGeneration(): number {
    return this.record.keyGeneration
  }

  get lastUsedAt(): Date | null {
    return this.record.lastUsedAt
  }

  allows(scope: string): boolean {
    return this.record.scopes.includes(scope)
  }

  /**
   * 個人のデータの鍵を開き、work の間だけ渡す（#304 の design-keys.md）。鍵は CryptoKey（取り出せない）にして渡し、
   * 生のバイト列はすぐ 0 で埋める。work は、鍵を外の変数やキャッシュに残さない。
   * requestKey は、書く道具が request_id から ID を作る鍵
   */
  async withDataKey<T>(work: (key: ValueKey, requestKey: McpRequestKey) => Promise<T>): Promise<T> {
    const { id, userId, keyGeneration, sealedWrap } = this.record
    const kek = await deriveMcpKek(this.secret, id)
    const raw = await unwrapKeyBytes(kek, mcpWrapContext(userId, id, keyGeneration), this.openWrap(sealedWrap))
    let key: DataKey
    let requestKey: McpRequestKey
    try {
      key = await importAesKey(raw)
      requestKey = await deriveMcpRequestKey(raw, id)
    } finally {
      raw.fill(0)
    }
    return work({ version: keyGeneration, key }, requestKey)
  }

  close(): void {
    this.secret.fill(0)
  }
}

export class McpAuthenticator {
  constructor(
    private readonly deps: {
      repository: Pick<McpTokenRepository, "find" | "touch" | "openWrap">
      environment: string
      now?: () => Date
    }
  ) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date()
  }

  /** `Authorization` ヘッダのトークンを確かめる。何が違っても null（理由は呼ぶ側にも分けない） */
  async authenticate(header: string | null): Promise<McpSession | null> {
    const token = parseMcpToken(BEARER.exec(header ?? "")?.[1] ?? "")
    if (!token) return null
    let session: McpSession | null = null
    try {
      const { repository, environment } = this.deps
      const record = await repository.find(token.id)
      const genuine = matchesHash(await deriveMcpProof(token.secret, token.id), record?.proofHash ?? NO_HASH)
      if (genuine && record && isUsable(record, environment, this.now())) {
        session = new McpSession(record, token.secret, (sealed) => repository.openWrap(sealed))
      }
      return session
    } finally {
      if (!session) token.secret.fill(0)
    }
  }

  /** 最後に使った日時を、前から間が空いていれば書く */
  async recordUse(session: McpSession): Promise<void> {
    const now = this.now()
    const staleBefore = new Date(now.getTime() - LAST_USED_INTERVAL_MS)
    if (session.lastUsedAt && session.lastUsedAt >= staleBefore) return
    await this.deps.repository.touch(session.tokenId, now, staleBefore)
  }
}

function isUsable(
  record: McpTokenRecord,
  environment: string,
  now: Date
): record is McpTokenRecord & { sealedWrap: string } {
  const { keySet } = record
  return (
    record.environment === environment &&
    record.expiresAt > now &&
    record.sealedWrap !== null &&
    keySet !== null &&
    keySet.generation === record.keyGeneration &&
    keySet.authKeyHash !== null &&
    keySet.encryptionStartedAt !== null
  )
}
