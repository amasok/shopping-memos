# Tasks

各タスクは RED → GREEN → REFACTOR の順。かっこ内は、そのタスクでテストを書く specs の Scenario。1 つのブランチ `feature/433-mcp-notices` と 1 つの PR にする。

触るファイル: `schema.ts`・`migrations/`、`src/modules/notifications/`（`notificationKinds.ts`・`runWithNotices.ts`・`dispatchPush.ts`・`DrizzleNotificationRepository.ts`・`NotificationRepository.ts`・`NotificationListService.ts`）、`src/modules/mcp/`（`writeRequest.ts`・書く道具 4 つ・`deletionNotice.ts`）、`src/app/api/mcp/route.ts`、`policies.ts`、`pushMessages.ts`、`src/components/features/notifications/`（`messages.ts`・`NoticeRow.tsx`・`HomeNotices.tsx`）、`NotificationsContext.tsx`、`src/app/privacy/page.tsx`

- [x] 1.1 `item_count` の migration、件数を足す書き込み、一覧で返す件数（「追加の件数がまとまる」「見た後の操作は新しく数える」「件数のない前のお知らせと重なったら数を出さない」の DB の分）
- [x] 1.2 種類 3 つと、書く道具 4 つで書く前に残す処理（「操作の種類ごとに別の行になる」「見ただけと断られた入力では残らない」「呼び直しで件数は増えない」「残せなければ書かない」「削除はお知らせに 1 行で残る」）
- [x] 1.3 区分 `agent` とプッシュの上限（「追加がすぐ届く」「エージェントが続けて書いても 1 回だけ鳴る」「追加の直後の削除も鳴る」「エージェントの操作で安全のお知らせは止まらない」）
- [x] 1.4 お知らせの文とホームの順番（「参加の申し込みがホームに残る」と、件数がある・ないの文）
- [x] 1.5 プライバシーポリシー・`docs/ARCHITECTURE.md`・`AGENTS.md`。lint・関係するテスト・`spec:validate`
- [x] 1.5b 進行中のリストに入っている商品を消さない（design の D6。「進行中のリストに入っている商品は消せない」「買い終えたリストの商品は消せる」）。`McpTargetReader.ts`・`DrizzleMcpItemReader.ts`・`deleteItemsTool.ts` と、道具の説明・`docs/ARCHITECTURE.md`
- [x] 1.6 Preview で確かめる → リリース（ユーザーの確認）→ archive（2026-12-26 に本番。リリース #436）
