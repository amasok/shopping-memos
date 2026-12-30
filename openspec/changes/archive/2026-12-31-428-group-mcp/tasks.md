# Tasks

各タスクは RED → GREEN → REFACTOR の順。かっこ内は、そのタスクでテストを書く specs の Scenario。DB を通す確かめは `*.db.test.ts`。段階ごとに別のブランチと PR にする。始めるのは、#300 を本番で on にした後。

## 段階 1: 設定と許可

触るファイル: `schema.ts`・`migrations/`、`src/infrastructure/trpc/routers/`、`src/modules/e2ee/`、`src/modules/identity/`、`DrizzleGroupInviteRepository.ts`・`GroupInviteService.ts`・`GroupQrService.ts`・`encryptedGroup.ts`、`accountDeletionExecution.ts`、`src/modules/notifications/`、`src/components/features/groups/`、`src/app/groups/[id]/page.tsx`

- [x] 1.1 列 4 つの migration（expand）と、使えるかを決める条件（「全員が許可するまで使えない」「許可していない人が入ると止まる」）
- [x] 1.2 `groupAgents` のルーターと、使えるかの変化を求める純粋関数（「1 人だけのグループはすぐ使える」「許可した後は止め方だけが出る」「オフにすると許可を取り直す」「メンバーは設定を変えられない」「鍵を持つことを示せない人は許可できない」「暗号化の済んでいないグループではオンにできない」「まだの人の名前はオーナーだけに出る」「送り直したオンの要求は何も変えない」「削除はオーナーが別に許す」「設定をオフにすると削除の許しも消える」）
- [x] 1.3 参加・退出・退会との組み合わせ（「参加し直した人の許可は残っていない」「参加する前に見せて、参加で許可になる」「見せた後にオンになったグループでは許可にならない」「最後のまだの人が抜けると使えるようになる」「許可の途中で加わった人にも許可を求める」「引き継いでも設定は変わらない」「まだ許可していない人が引き継いでも許可できる」「メンバーが QR を読み直しても許可は変わらない」）
- [x] 1.4 お知らせの種類 4 つと「済み」の判断（「許可の求めが届き、許可すると済みになる」「使えるようになったことが 1 回だけ届く」「取り下げただけでは止まった知らせを出さない」）
- [x] 1.5 グループの画面・招待・QR・承認の画面の文（「渡るものを見てから許可する」「抜ける前に商品が残ることを知らせる」）

## 段階 2: 見る

触るファイル: `src/shared/schemas/mcpTokens.ts`、`src/modules/mcp/`、`groupChain.ts`、`src/modules/e2ee/domain/crypto/groupKey.ts`、`src/app/api/mcp/route.ts`・`endpoint.ts`、`src/components/features/settings/`

- [x] 2.1 `openChain` を移し、グループの鍵を開く処理と、`no-group-keys.test.ts` の例外を作る（「選んでいないグループと使えないグループの鍵は開かない」「前の鍵で書かれた商品も読める」「届いただけの鍵は開かない」）
- [x] 2.2 許可 `groups` と発行の画面（「今あるトークンではグループを使えない」「グループを付けないトークンには欄も出ない」「発行の前に弱くなる点を知らせる」）
- [x] 2.3 `list_groups` と `list_items` の `group_id`（「省けば個人の商品だけが返る」「使えるグループだけが並ぶ」「選んだグループの商品だけが返る」「使えないグループは理由を分けずに断る」「オフにすると次の呼び出しから止まる」）

## 段階 3: 書く

- [x] 3.1 `add_items`・`update_item`・`delete_items`・`create_shopping_list` の `group_id`（「足した商品がメンバーの端末に届く」「グループと個人は混ぜられない」「オーナーが削除を許したグループの商品だけ消せる」「グループの進行中のリストにある商品は消せない」「リストの名前を読めなければグループの商品を消さない」「入れ替え待ちの間は読めるが書けない」「グループを省くと、グループと他人の商品には書けない」「途中で鍵が替わっても二重にならない」「グループを省いた呼び直しは今と同じ ID になる」）
- [x] 3.2 グループの操作のお知らせの種類 3 つとプッシュ。`notifications.details` の migration（expand）、`notificationKinds.ts`・`dispatchPush.ts`（削除の上限の枠）・`messages.ts`（名前と件数の両方を入れた文）・`runWithNotices.ts`（人ごとに足す）・`DrizzleNotificationRepository.ts`・`NotificationsContext.tsx`（解く処理）・`HomeNotices.tsx`（メンバーの名前）・`encryptedColumns.ts`・`schema.ts` のコメント（「グループの商品の操作は全員に届く」「だれが何を消したかが分かる」「多くなっても人ごとの件数は落ちない」「メンバーの一覧を読めなければ人を出さない」「消した商品の名前はサーバーで読めない」「鍵を開けない人には件数だけが出る」「グループのリストの作成は持ち主だけに届く」「グループの商品の削除も大事なお知らせの後ろに並ぶ」「グループの商品の削除は安全の通知として届かない」）
- [x] 3.3 プライバシーポリシー・`docs/ARCHITECTURE.md`・`AGENTS.md`・`rollback.md`・`encryption-keys.md`（「ポリシーでグループの扱いが分かる」）。archive のときに、`mcp-server` の Purpose の「グループの商品は扱わない」も直す
- [x] 3.4 E2E を 1 本（オンにする → もう 1 人が許可する → グループの商品を足す → もう 1 人にお知らせが届く → オーナーがオフにする → 断られる）。全体のセキュリティレビュー
- [x] 3.5 Preview で 2 人で確かめる → リリース（ユーザーの確認の後にタグ。`docs/operations/release.md`）→ Muse でグループの商品を足す
