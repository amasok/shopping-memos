import type { McpScope } from "@/shared/schemas/mcpTokens"
import { z } from "@/shared/schemas/z"
import type { McpSession } from "./McpAuthenticator"

/** 道具が呼んだ人について知ってよいこと。鍵は withDataKey の中でだけ使える */
export type McpToolContext = Pick<McpSession, "userId" | "keyGeneration" | "withDataKey">

/**
 * 道具の結果。message は決まった文だけにし、入力の値・商品の名前・エラーのメッセージを入れない
 * （名前に入った指示が、データの欄の外に出ないように。応答をログに残すエージェントもあるため）
 */
export type McpToolResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; code: string; message: string }

export interface McpTool {
  name: string
  /** 要る許可。持たないトークンには、一覧に出さず、「ない道具」として断る */
  scope: McpScope
  description: string
  /** 入力の JSON Schema */
  inputSchema: { type: "object"; [key: string]: unknown }
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean }
  run(input: unknown, context: McpToolContext): Promise<McpToolResult>
}

/** 入力を schema で確かめてから run を呼ぶ道具を作る。合わない入力には、fieldErrors の決まった文を返す */
export function defineTool<Shape extends z.ZodRawShape>(
  spec: Omit<McpTool, "inputSchema" | "run"> & {
    schema: z.ZodObject<Shape, z.core.$strict>
    fieldErrors: Record<keyof Shape & string, string>
    run(input: z.output<z.ZodObject<Shape, z.core.$strict>>, context: McpToolContext): Promise<McpToolResult>
  }
): McpTool {
  const { schema, fieldErrors, run, ...rest } = spec
  return {
    ...rest,
    inputSchema: z.toJSONSchema(schema, { io: "input" }) as McpTool["inputSchema"],
    async run(input, context) {
      const parsed = schema.safeParse(input ?? {})
      if (parsed.success) return run(parsed.data, context)
      const wrong = new Set(parsed.error.issues.map(({ path }) => path[0]))
      const messages = Object.entries<string>(fieldErrors).flatMap(([field, text]) => (wrong.has(field) ? [text] : []))
      return {
        ok: false,
        code: "invalid_input",
        message: messages.join("") || "使えない項目があるか、入力の形が違います。",
      }
    },
  }
}
