import { idSchema } from "./common"
import { MAX_KEY_VERSION, authKeySchema, bytes32Schema, expectedUserIdSchema, keyWrapSchema } from "./e2ee"
import { z } from "./z"

/** 外部のエージェントのトークン（#304）の決まり。サーバーの検証と端末で共用する */

/** 許す操作。read はいつも付く */
export const MCP_SCOPES = ["read", "write", "delete"] as const
export type McpScope = (typeof MCP_SCOPES)[number]

/** 今の版で発行できる許可。道具を足す段階で増やす（先に付けると、前のトークンの許可が後から広がる） */
const ISSUABLE_SCOPES = ["read", "write"] as const satisfies readonly McpScope[]

/** 期限の選択肢（日） */
export const MCP_TOKEN_DAYS = [30, 90, 180] as const
export const DEFAULT_MCP_TOKEN_DAYS = 90
export type McpTokenDays = (typeof MCP_TOKEN_DAYS)[number]

/** 1 人が同時に使えるトークンの数 */
export const MAX_MCP_TOKENS = 5
/** トークンに付ける名前の長さ */
export const MCP_TOKEN_NAME_MAX = 50

/** 発行を断るときの符号（TRPCError の message）。鍵の組の状態で断るときは E2EE_ERRORS */
export const MCP_TOKEN_ERRORS = {
  /** MCP_SERVER が on でない */
  off: "MCP_SERVER_OFF",
  /** 使えるトークンが上限まである */
  limit: "MCP_TOKEN_LIMIT",
} as const
export type McpTokenErrorCode = (typeof MCP_TOKEN_ERRORS)[keyof typeof MCP_TOKEN_ERRORS]

/** トークンの ID。包みと証しの材料になるので、書き方を 1 つ（小文字の UUID）に決める */
export const mcpTokenIdSchema = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)

/** 発行。strict にして、トークンの秘密の部分など余計な値を受け取らない */
export const issueMcpTokenInputSchema = z
  .object({
    id: mcpTokenIdSchema,
    authKey: authKeySchema,
    /** トークンから導いた証しの値の SHA-256 */
    proofHash: bytes32Schema,
    /** トークンから導いた鍵で包んだ、個人のデータの鍵 */
    wrappedDataKey: keyWrapSchema,
    /** 端末が包みの AAD に入れた、個人の鍵の世代 */
    generation: z.number().int().min(1).max(MAX_KEY_VERSION),
    name: z.string().trim().min(1).max(MCP_TOKEN_NAME_MAX),
    scopes: z
      .array(z.enum(ISSUABLE_SCOPES))
      .refine((scopes) => scopes.includes("read") && new Set(scopes).size === scopes.length),
    days: z.literal(MCP_TOKEN_DAYS).default(DEFAULT_MCP_TOKEN_DAYS),
    expectedUserId: expectedUserIdSchema,
  })
  .strict()
export type IssueMcpTokenInput = z.infer<typeof issueMcpTokenInputSchema>

export const revokeMcpTokenInputSchema = z.object({ id: idSchema, expectedUserId: expectedUserIdSchema }).strict()
