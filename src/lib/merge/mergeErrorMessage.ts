import { failureMessage } from "@/lib/failureMessage"
import { CLIENT_TOO_OLD, MERGE_TIMED_OUT } from "@/shared/schemas/sync"

/**
 * ゲストのデータの取り込みに失敗したときに、画面に出す文言（#388）。
 * エラーの message には、サーバーの符号（CLIENT_TOO_OLD など）やブラウザーの英語の文が入るので、そのまま出さない
 */
export function mergeErrorMessage(error: unknown, options: { online: boolean }): string {
  const { data, message } = (error ?? {}) as { data?: { code?: string } | null; message?: unknown }
  if (message === CLIENT_TOO_OLD) return "アプリが古いため取り込めませんでした。アプリを更新してからもう一度お試しください"
  if (message === MERGE_TIMED_OUT) {
    return "時間がかかりすぎたため、データの取り込みを途中で止めました。データはこの端末に残っています。もう一度お試しください"
  }
  switch (data?.code) {
    case "TOO_MANY_REQUESTS":
      return "リクエストが多すぎます。しばらくしてからお試しください"
    case "UNAUTHORIZED":
      // セッション切れと、別のタブで利用者が替わったとき（SESSION_USER_CHANGED）
      return "ログインの状態が変わったため取り込めませんでした。アプリを開き直してください"
    default:
      return failureMessage("データを取り込めませんでした", options)
  }
}
