import { E2eeError, requireAuthKey } from "@/modules/e2ee/application/services/keySetGuards"
import { E2EE_ERRORS } from "@/shared/schemas/e2ee"
import { MAX_MCP_TOKENS, MCP_TOKEN_ERRORS, type IssueMcpTokenInput } from "@/shared/schemas/mcpTokens"
import { McpTokenError } from "../../domain/errors"
import type { McpTokenRepository, McpTokenSummary } from "../../domain/repositories/McpTokenRepository"
import { mcpTokenExpiresAt } from "../../domain/token"

/** 外部のエージェントのトークンの発行・一覧・取り消し（#304）。userId はログイン中の本人のもの */
export class McpTokenService {
  private readonly now: () => Date

  constructor(
    private readonly deps: { repository: McpTokenRepository; isServerOn: () => boolean; now?: () => Date }
  ) {
    this.now = deps.now ?? (() => new Date())
  }

  /**
   * 発行する。鍵を持つこと（authKey）を示した、移行済みの人だけ。
   * onAuthorized は authKey が合った後・書く前に呼ぶ（回数の上限。投げれば何も変えない）
   */
  async issue(
    userId: string,
    input: IssueMcpTokenInput,
    onAuthorized: () => Promise<void>
  ): Promise<{ expiresAt: Date }> {
    if (!this.deps.isServerOn()) throw new McpTokenError(MCP_TOKEN_ERRORS.off)
    return this.deps.repository.withLock(userId, async (locked) => {
      const keySet = requireAuthKey(locked, input.authKey)
      await onAuthorized()
      if (keySet.generation !== input.generation) throw new E2eeError(E2EE_ERRORS.keyOutdated)
      // 平文の行が残っている人に使わせると、操作の記録に中身が残りうる
      if (!keySet.encryptionStartedAt || !keySet.migratedAt) throw new E2eeError(E2EE_ERRORS.migrationIncomplete)
      const now = this.now()
      if ((await locked.countUsable(now)) >= MAX_MCP_TOKENS) throw new McpTokenError(MCP_TOKEN_ERRORS.limit)
      const expiresAt = mcpTokenExpiresAt(now, input.days)
      await locked.insert({
        id: input.id,
        name: input.name,
        proofHash: input.proofHash,
        wrappedDataKey: input.wrappedDataKey,
        keyGeneration: keySet.generation,
        scopes: input.scopes,
        createdAt: now,
        expiresAt,
      })
      return { expiresAt }
    })
  }

  // 一覧と取り消しは、MCP_SERVER が off でも使える（on に戻すと、残っているトークンがまた使えるため）

  list(userId: string): Promise<McpTokenSummary[]> {
    return this.deps.repository.list(userId)
  }

  revoke(userId: string, tokenId: string): Promise<void> {
    return this.deps.repository.revoke(userId, this.now(), tokenId)
  }

  revokeAll(userId: string): Promise<void> {
    return this.deps.repository.revoke(userId, this.now())
  }
}
