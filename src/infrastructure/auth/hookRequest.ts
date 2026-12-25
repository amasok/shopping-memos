import { APIError } from "better-auth/api"

/** otpHooks と passkeyHooks で共用する、リクエストの断り方と本文の書き換え */

export function badRequest(code: string, message: string): never {
  throw new APIError("BAD_REQUEST", { code, message })
}

/**
 * 本文を、許したキーだけにして書き換える。hooks.before から { context: { body } } を返すと、
 * Better Auth は元の本文と混ぜる（defu）ので、余計なキー（name・image など）が残る。そのため本文そのものを書き換える
 */
export function replaceBody(ctx: { body?: unknown }, next: Record<string, unknown>): void {
  const body = ctx.body as Record<string, unknown>
  for (const key of Object.keys(body)) delete body[key]
  Object.assign(body, next)
}
