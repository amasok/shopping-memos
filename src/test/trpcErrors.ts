import { TRPCError } from "@trpc/server"
import { getHTTPStatusCodeFromError } from "@trpc/server/http"

/** サーバーが返すエラー（端末に届く TRPCClientError の形。message は符号） */
export function serverError(message: string, code: TRPCError["code"] = "CONFLICT") {
  return Object.assign(new Error(message), { data: { code } })
}

/**
 * createCaller を、端末の tRPC クライアントの代わりに使う。createCaller は TRPCError をそのまま投げるが、
 * 端末に届くエラーは data を持つので、同じ所に同じ値を付ける（端末のコードは data で、サーバーの答えと見分ける）
 */
export function asClient<T extends object>(caller: T): T {
  return new Proxy(caller, {
    get(target, name) {
      const value: unknown = Reflect.get(target, name)
      return typeof value === "function" || (typeof value === "object" && value !== null) ? asClient(value) : value
    },
    async apply(target, self, args) {
      try {
        return await Reflect.apply(target as (...input: unknown[]) => unknown, self, args)
      } catch (error) {
        if (!(error instanceof TRPCError)) throw error
        throw Object.assign(error, { data: { code: error.code, httpStatus: getHTTPStatusCodeFromError(error) } })
      }
    },
  })
}
