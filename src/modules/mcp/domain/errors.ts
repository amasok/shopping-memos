import type { McpTokenErrorCode } from "@/shared/schemas/mcpTokens"

/** トークンの発行を断る理由（#304）。message は符号だけで、値・鍵・ID は含めない */
export class McpTokenError extends Error {
  constructor(readonly code: McpTokenErrorCode) {
    super(code)
    this.name = "McpTokenError"
  }
}
