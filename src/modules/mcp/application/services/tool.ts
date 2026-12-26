import type { McpScope } from "@/shared/schemas/mcpTokens"
import { z } from "@/shared/schemas/z"
import type { McpSession } from "./McpAuthenticator"

/** 道具が呼んだ人について知ってよいこと。鍵は withDataKey の中でだけ使える */
export type McpToolContext = Pick<McpSession, "userId" | "tokenId" | "keyGeneration" | "withDataKey">

/**
 * 道具の結果。message は決まった文だけにし、入力の値・商品の名前・エラーのメッセージを入れない
 * （名前に入った指示が、データの欄の外に出ないように。応答をログに残すエージェントもあるため）
 */
export type McpToolResult =
  | { ok: true; data: Record<string, unknown> }
  | {
      ok: false
      code: string
      message: string
      /** 途中まで書けた分など、エラーと一緒に返すもの */
      data?: Record<string, unknown>
      /** 元のエラー。種類だけをログに出し、応答には入れない */
      cause?: unknown
    }

export type McpToolRefusal = Extract<McpToolResult, { ok: false }>

export interface McpTool {
  name: string
  /** 要る許可。持たないトークンには、一覧に出さず、「ない道具」として断る */
  scope: McpScope
  description: string
  /** 入力の JSON Schema */
  inputSchema: { type: "object"; [key: string]: unknown }
  /** readOnlyHint が false の道具は、書く回数の上限にも数える */
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean }
  /** 「グループの商品も」（groups）を許したトークンに、代わりに見せて動かす、グループを選べる形（#428） */
  withGroups?: McpTool
  run(input: unknown, context: McpToolContext): Promise<McpToolResult>
}

/** 合わない所を並べる数。全部は並べない（50 件の全部の欄が違うと、応答が大きくなる） */
const MAX_INPUT_ERRORS = 10

export function invalidInput(message: string): McpToolRefusal {
  return { ok: false, code: "invalid_input", message }
}

/**
 * 合わない欄の文。配列の中なら、何番目かを付ける。path に入るのは schema の項目の名前と番号だけ
 * （知らない項目の名前は、入力の値なので path に入らない）
 */
function describeIssue(path: readonly PropertyKey[], fieldErrors: Record<string, string>): string | undefined {
  const fields = path.filter((part) => typeof part === "string")
  const position = path.find((part) => typeof part === "number")
  const text = fieldErrors[fields.join(".")]
  return text !== undefined && position !== undefined ? `${fields[0]} の ${position + 1} 番目: ${text}` : text
}

/**
 * 入力を schema で確かめてから run を呼ぶ道具を作る。合わない入力には、fieldErrors の決まった文を返す。
 * 配列の中の項目の文は「items.name」のように、番号を抜いた名前で引く
 */
export function defineTool<Shape extends z.ZodRawShape>(
  spec: Omit<McpTool, "inputSchema" | "run"> & {
    schema: z.ZodObject<Shape, z.core.$strict>
    fieldErrors: Record<keyof Shape & string, string> & Record<string, string>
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
      const messages = new Set(parsed.error.issues.flatMap(({ path }) => describeIssue(path, fieldErrors) ?? []))
      return invalidInput(
        [...messages].slice(0, MAX_INPUT_ERRORS).join("") || "使えない項目があるか、入力の形が違います。"
      )
    },
  }
}
