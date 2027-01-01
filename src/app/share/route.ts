import { SHARED_PASTE_HREF } from "@/lib/routes"

/**
 * ほかのアプリの「共有」が、Service Worker で受けられずにサーバーまで届いたとき（#493。openspec の share-in）
 *
 * 文は暗号化されていないので、本文を読まず、保存も記録もせずに、画面へ移すだけにする（画面が、共有し直すか貼り付けるよう出す）。
 * request を引数に取らない（本文・Cookie・送り元のどれにも触れない）。何も変えないので、ほかのサイトからの POST でも害はない
 */
export function POST(): Response {
  return new Response(null, { status: 303, headers: { Location: SHARED_PASTE_HREF, "Cache-Control": "no-store" } })
}
