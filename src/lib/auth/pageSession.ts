/**
 * この画面を読み込んでから、ログイン中になったユーザーの ID（順に。同じユーザーの入り直しも数える）。
 *
 * 一度でもログイン中になった画面には、前のログインの状態（取り込みの済み・React Query のキャッシュなど）が残る。
 * その画面でのログインは、必ず読み込み直して移る（#299）。メモリだけに置くので、読み込み直すと空になる
 */
const signIns: string[] = []

export function recordSignIn(userId: string): void {
  signIns.push(userId)
}

export function signInsOnThisPage(): readonly string[] {
  return [...signIns]
}

/** テスト用 */
export function resetSignIns(): void {
  signIns.length = 0
}
