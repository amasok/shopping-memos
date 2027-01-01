// Service Worker（src/app/sw.ts）も読み込むので、DOM・React に依存させない

/**
 * 画面のクエリ名。Service Worker はここにある名前を無視して、プリキャッシュの HTML を返す（オフラインでも開ける）。
 * 入れてよいのは、クエリを端末側だけで読み、サーバーの応答が変わらない静的なページのものだけ（/login などは入れない）
 */
export const PAGE_QUERY = {
  listDetail: { id: "id" },
  newList: { itemIds: "itemIds", itemId: "itemId", groupId: "groupId" },
  history: { completed: "completed" },
  paste: { from: "from" },
} as const

/** Service Worker が無視するクエリ名の一覧 */
export const CLIENT_ONLY_QUERY_NAMES: readonly string[] = Object.values(PAGE_QUERY).flatMap((names) => Object.values(names))

/** お知らせの画面。プッシュ通知を押したときに、Service Worker と画面の両方が使う（#376） */
export const NOTICES_PATH = "/notifications"

/** まとめて追加の画面（#493） */
export const PASTE_PATH = "/lists/paste"

/** 共有で受け取ったときのまとめて追加の URL。受け取った文は入れない。Service Worker・サーバー・画面が使う */
export const SHARED_PASTE_HREF = `${PASTE_PATH}?${PAGE_QUERY.paste.from}=share`

/** ほかのアプリの「共有」の送り先（manifest の share_target。POST だけ） */
export const SHARE_PATH = "/share"

/** リスト詳細の URL。静的ルート（プリキャッシュできる）に ID をクエリで渡す */
export function listDetailHref(listId: string): string {
  return `/lists/detail?${PAGE_QUERY.listDetail.id}=${encodeURIComponent(listId)}`
}

/** リストの作成画面の URL。itemIds は初めから選んでおく商品、groupId は作る先のグループ（個人なら付けない） */
export function newListHref({ itemIds = [], groupId }: { itemIds?: readonly string[]; groupId?: string } = {}): string {
  const query: string[] = []
  // カンマはそのまま（itemIds=<A>,<B>）。ID は念のため符号化する
  if (itemIds.length > 0) query.push(`${PAGE_QUERY.newList.itemIds}=${itemIds.map(encodeURIComponent).join(",")}`)
  if (groupId) query.push(`${PAGE_QUERY.newList.groupId}=${encodeURIComponent(groupId)}`)
  return query.length > 0 ? `/lists/new?${query.join("&")}` : "/lists/new"
}

/** 購入完了した直後の履歴の URL。履歴の画面が「元に戻す」の知らせを出す（#262） */
export function completedHistoryHref(listId: string): string {
  return `/history?${PAGE_QUERY.history.completed}=${encodeURIComponent(listId)}`
}
