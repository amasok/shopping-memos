import "server-only"
import { REQUEST_LIMITS } from "@/shared/schemas/limits"
import { createLimiter, type Limiter } from "./limiter"

/**
 * 回数の上限の表（#239。決めた理由は change の design の D4）。値を変えるときはここだけを直す。
 * limiter はモジュールに 1 つずつ（メモリの回数と Redis の ephemeralCache をリクエストをまたいで使うため）。
 */
export const policies = {
  /** GET /api/ogp: 送信元 IP ごとに 1 分 60 回。いつもメモリ（ログインなしで呼べるので Redis を使わない） */
  ogp: createLimiter({ name: "ogp", limit: 60, windowSec: 60, store: "memory" }),
  /** identity.joinByInviteCode: 送信元 IP ごとに 1 時間 30 回 */
  joinByInviteCode: createLimiter({ name: "joinByInviteCode", limit: 30, windowSec: 3600, store: "redis-or-memory" }),
  /** sync.merge: ユーザーごとに 1 時間 20 回。端末も分け方を決めるのに使うので、値は limits.ts に置く（#404） */
  syncMerge: createLimiter({ name: "syncMerge", limit: REQUEST_LIMITS.mergeCallsPerHour, windowSec: 3600, store: "redis-or-memory" }),
  /** sync.push: ユーザーごとに 1 分 60 回 */
  syncPush: createLimiter({ name: "syncPush", limit: 60, windowSec: 60, store: "redis-or-memory" }),
  /** e2ee.setup: ユーザーごとに 1 時間 20 回（#299） */
  e2eeSetup: createLimiter({ name: "e2eeSetup", limit: 20, windowSec: 3600, store: "redis-or-memory" }),
  /**
   * e2ee の包みの追加と復旧キーの差し替え: ユーザーごと・送信元 IP ごとに 24 時間 10 回（合わせて数える。#299）。
   * 変更のたびに通知のメールを送るので、送信サービスの 1 日の上限（ログインのコードと共用）を使い切らせない。
   * authKey が合った要求だけを数える（セッションだけを持つ他人に、本人の枠を使い切らせない）。
   * 包みの削除は数えない（足した分しか消せず、本人が身に覚えのない包みを消すのを止めない）
   */
  e2eeWrapChangePerUser: createLimiter({ name: "e2eeWrapUser", limit: 10, windowSec: 86400, store: "redis-or-memory" }),
  e2eeWrapChangePerIp: createLimiter({ name: "e2eeWrapIp", limit: 10, windowSec: 86400, store: "redis-or-memory" }),
  /** e2ee の移行と、groupKeys の切り替え（pendingRows・reencrypt・完了を合わせて）: ユーザーごとに 1 分 120 回（#299・#300） */
  e2eeMigration: createLimiter({ name: "e2eeMigration", limit: 120, windowSec: 60, store: "redis-or-memory" }),
  /** groupKeys の公開鍵の登録・切り替えの開始・鍵の入れ替え・包みの保存（合わせて数える）: ユーザーごとに 1 分 60 回（#300） */
  e2eeGroupKeys: createLimiter({ name: "e2eeGroupKeys", limit: 60, windowSec: 60, store: "redis-or-memory" }),
  /** groupInvites のメールの招待: ユーザーごとに 1 時間 30 回（#300）。メールの数の上限は、これとは別に DB で数える */
  groupInvite: createLimiter({ name: "groupInvite", limit: 30, windowSec: 3600, store: "redis-or-memory" }),
  /** groupInvites の QR の読み取りと参加（合わせて数える）: 送信元 IP ごとに 1 時間 30 回（#300） */
  groupQr: createLimiter({ name: "groupQr", limit: 30, windowSec: 3600, store: "redis-or-memory" }),
  /**
   * e2ee の作り直しの申し込みと実行（合わせて数える）: ユーザーごとに 1 時間 20 回（#299）。
   * 取り消しは数えない（セッションだけを持つ他人が枠を使い切って、本人の取り消しを止められないように）
   */
  e2eeReset: createLimiter({ name: "e2eeReset", limit: 20, windowSec: 3600, store: "redis-or-memory" }),
  /**
   * accountDeletion.request: ユーザーごとに 24 時間 3 回（#360）。内容の誤りと二重の申し込みは数えない
   * （同時に届いた二重の申し込みは、数えることがある）。
   * 取り消しは数えない（セッションだけを持つ他人が枠を使い切って、本人の取り消しを止められないように）
   */
  accountDeletion: createLimiter({ name: "accountDeletion", limit: 3, windowSec: 86400, store: "redis-or-memory" }),
  /**
   * emailChange.start（#462）: ユーザーごとに 24 時間 5 回、送信元 IP ごとに 24 時間 10 回、宛先ごとに 24 時間 5 回。
   * 宛先のキーは用途を分けた HMAC。宛先の上限を超えても断らず、メールだけ送らない（応答から、ほかの人の要求が分からないように）
   */
  emailChangePerUser: createLimiter({ name: "emailChangeUser", limit: 5, windowSec: 86400, store: "redis-or-memory" }),
  emailChangePerIp: createLimiter({ name: "emailChangeIp", limit: 10, windowSec: 86400, store: "redis-or-memory" }),
  emailChangePerRecipient: createLimiter({ name: "emailChangeTo", limit: 5, windowSec: 86400, store: "redis-or-memory" }),
  /**
   * 退会でグループを読めなくなりうることを、残るメンバーに知らせるメール（#360 の design D5）: グループごとに 24 時間に 1 回、
   * 申し込む人ごとに 24 時間 20 通。申し込みと取り消しのくり返しで、送信サービスの 1 日の上限（ログインのコードと共用）を使い切らせない
   */
  groupKeyLossPerGroup: createLimiter({ name: "groupKeyLossGroup", limit: 1, windowSec: 86400, store: "redis-or-memory" }),
  groupKeyLossPerRequester: createLimiter({ name: "groupKeyLossUser", limit: 20, windowSec: 86400, store: "redis-or-memory" }),
  /**
   * /api/mcp（#304）: トークンを確かめる前に、送信元 IP ごとに 1 分 300 回。いつもメモリ（トークンなしで呼べるので Redis を使わない）。
   * クラウドのエージェントでは多くの人が同じ IP から来るので、緩くする
   */
  mcpPerIp: createLimiter({ name: "mcpIp", limit: 300, windowSec: 60, store: "memory" }),
  /** /api/mcp（#304）: トークンごとに 1 分 60 回 */
  mcpPerToken: createLimiter({ name: "mcpToken", limit: 60, windowSec: 60, store: "redis-or-memory" }),
  /** /api/mcp の書く道具（#304）: ユーザーごとに 1 分 20 回と、24 時間 200 回。トークンを替えても合わせて数える */
  mcpWritePerMinute: createLimiter({ name: "mcpWriteMinute", limit: 20, windowSec: 60, store: "redis-or-memory" }),
  mcpWritePerDay: createLimiter({ name: "mcpWriteDay", limit: 200, windowSec: 86400, store: "redis-or-memory" }),
  /**
   * mcpTokens.issue: ユーザーごとに 24 時間 10 回（#304）。authKey が合った要求だけを数える。発行のたびにメールを送るため。
   * 取り消しは数えない（止める側を止めない）
   */
  mcpTokenIssue: createLimiter({ name: "mcpTokenIssue", limit: 10, windowSec: 86400, store: "redis-or-memory" }),
  /** notifications.registerPush: ユーザーごとに 1 時間 60 回（#376）。起動のたびに 1 回呼ぶ */
  pushRegister: createLimiter({ name: "pushRegister", limit: 60, windowSec: 3600, store: "redis-or-memory" }),
  /**
   * グループのお知らせのプッシュ（#376 の design D7）: 相手・種類・グループごとに 6 時間に 1 回、相手ごとに 24 時間 20 回。
   * 申し込みや招待のくり返しで、相手の端末を鳴らし続けさせない。超えた分は、アプリの中のお知らせにだけ残る
   */
  pushGroupPerKind: createLimiter({ name: "pushGroupKind", limit: 1, windowSec: 21600, store: "redis-or-memory" }),
  pushGroupPerUser: createLimiter({ name: "pushGroupUser", limit: 20, windowSec: 86400, store: "redis-or-memory" }),
  /** 安全のお知らせのプッシュ: 相手ごとに 24 時間 20 回。他人の出来事で使い切られないよう、グループの枠とは別に数える */
  pushSafetyPerUser: createLimiter({ name: "pushSafetyUser", limit: 20, windowSec: 86400, store: "redis-or-memory" }),
  /**
   * 外部のエージェントの操作のお知らせのプッシュ（#433 の design D4）: 追加・変更・リスト作成を合わせて、相手ごとに 1 時間に 1 回。
   * 削除は、それとは別に 1 時間に 1 回。どちらも安全の枠では数えない
   */
  pushMcpWritePerUser: createLimiter({ name: "pushMcpWriteUser", limit: 1, windowSec: 3600, store: "redis-or-memory" }),
  pushMcpDeletionPerUser: createLimiter({ name: "pushMcpDeletionUser", limit: 1, windowSec: 3600, store: "redis-or-memory" }),
} satisfies Record<string, Limiter>

/** テスト用: 全部の limiter の回数を消す */
export function resetRateLimiters(): void {
  for (const limiter of Object.values(policies)) limiter.reset()
}
