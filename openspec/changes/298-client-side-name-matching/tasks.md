# Tasks

各タスクは RED → GREEN → REFACTOR の順。かっこ内は、そのタスクでテストを書く specs の Scenario（shopping / sync / data-protection）。DB を通す確かめは `*.db.test.ts`（`npm run test:db`）。

承認された change を先に develop に取り込み、段階ごとに `feature/298-client-side-name-matching-<段階>` のブランチと PR で実装する（feature-design.md の「承認の置き方」）。段階 1 をリリース A、段階 2 をリリース B（A が本番に出てから）、段階 3 をリリース C（B が本番に出てから。30 日の待ちは、全員がログインし直したことを確かめて 2026-12-22 に外した）で出す（design の D4）。archive は段階 3 の PR で行う。DB の migration はない。

## 段階 1: サーバーが版 2（`itemIds`）を受け付ける（expand）

- [x] 1.1 `src/shared/schemas/limits.ts` に `REQUEST_LIMITS.compoundItemIds`（1000）と `compoundRecordBytes`（96KB）を足す。`pushPatches.ts` の複合操作の patch のテストを先に書いて作る。版 2 用は `finishShopping`: `location`・`itemIds`・`checkedEntryIds`（必須）、`revertHistory`: `itemIds`（必須）。版 1 用は今の patch に `itemIds`・`checkedEntryIds` を省略できる形で足す（UUID の形と上限は確かめる）。sync.push の入力の patch の大きさの確かめを、複合操作だけ `compoundRecordBytes` にする
- [x] 1.2 `SUPPORTED_SYNC_PROTOCOL_VERSIONS` を `[1, 2]` にする（`SYNC_PROTOCOL_VERSION` は 1 のまま）。`SyncPushService` に要求の版を渡す。`shoppingCompletion.ts` に ID で当てる `applyFinishPlanByIds`・`applyRevertPlanByIds` を足し（`findScopedCandidatesByNames` を呼ばない）、版 2 の完了・取り消しはそれで当てる。完了は `checkedEntryIds` をサーバーのチェック済みの集まりと比べる（shopping「同期で届いた完了は操作の ID の商品だけを購入済みにする」「同期で届いた取り消しは操作の ID の商品だけを未購入に戻す」「同期で届いた完了は操作の時刻より新しい購入日時を上書きしない」「同期で届いた取り消しは操作の時刻より新しい購入日時を戻さない」「同期で届いた完了が途中で失敗したら何も反映しない」「同期で届いた取り消しが途中で失敗したら何も反映しない」「ほかのスコープの商品の ID は飛ばす」「論理削除された商品やない商品の ID は飛ばす」「itemIds のない完了・取り消しは断る」「itemIds が上限を超える操作は断る」「同期の完了と取り消しはカタログの商品の名前を読まない」「ほかの端末でチェックが変わった後の完了は conflict にする」。`*.db.test.ts`）
- [x] 1.3 版 1 の完了・取り消しは、`itemIds` があっても今のまま名前で照合する（design の D4「版の判定は要求の単位」。段階 3 で消える移行の振る舞いなので specs には書かず、`*.db.test.ts` のテストだけで守る）。既存の sync.push の完了・取り消しのテストを版 2 でも流し、状態の確かめ（使えない・削除済み・完了済み・購入履歴でない・古い操作）が `itemIds` での書き換えより先に効くことを確かめる（shopping の「同期で届いた…は conflict にする」「…は rejected にする」の各 Scenario）
- [x] 1.4 `npm run lint`・`npm run typecheck`・関係するテスト・`npm run test:db`・`npm run build`・`npm run test:e2e:local`

## 段階 2: 端末を版 2 に切り替える（リリース A が本番に出てから）

- [x] 2.1 `shoppingRepository.finishShopping`・`revertHistory` のテストを先に直し、patch に `itemIds`（端末で書き換えた商品の ID）と、完了には `checkedEntryIds` を入れる。`assertWithinPushLimits` を複合操作だけ `compoundRecordBytes` で見る。書き換える商品が上限を超えたら完了・取り消しを断る（shopping「ローカルファーストの完了は端末の DB を更新し複合操作を 1 つ積む」「ローカルファーストの完了は同じ名前の購入済みの商品の購入日時を変えない」「ローカルファーストの取り消しは端末の DB を戻し複合操作を 1 つ積む」「購入済みにする商品が上限を超えると端末の DB でも完了できない」「未購入に戻す商品が上限を超えると端末の DB でも取り消せない」）。ゲスト（キューなし）の振る舞いは変えない
- [x] 2.2 `SyncEngine` のテストを先に書き、キューの `itemIds` のない `finishShopping`・`revertHistory` を、送る前にユーザー DB から補い（design の D4）、キューに書き戻す（shopping「更新の前に積んだ完了は送る前にその完了で購入済みにした商品の ID を補う」「更新の前に積んだ取り消しも送る前に ID を補う」「リストが端末にない古い操作は空の配列で送る」）
- [x] 2.3 `SYNC_PROTOCOL_VERSION` を 2 にする（sync「端末は版 2 で同期する」「CLIENT_TOO_OLD を受けてもキューは残る」）
- [x] 2.4 `sync/domain/services/planGuestTagMerge.ts` のテストを先に書いて作る。`DataMergeContext.tsx` で、取り込みの前に自分の個人のタグを読み（design の D5 で決めた読み方）、付け替えてから送る。送らなかったタグはゲストの DB から消す側に数え、`pendingMerge` には付け替えた後の `tagIds` で残す（sync「同じ名前の自分のタグがあるゲストのタグは送らずに付け替える」「ゲストの同じ名前のタグは最初の 1 つだけを送る」「自分のタグを読めなければ取り込みは何も送らない」、data-protection「ゲストのデータのマージで同じ名前の個人のタグを使い回す」「ゲストに同じ名前のタグが 2 つあるとサーバーのタグは 1 つになる」）
- [x] 2.5 `npm run lint`・`npm run typecheck`・関係するテスト・`npm run test:db`・`npm run build`・`npm run test:e2e:local`

## 段階 3: サーバーの名前の照合を外す（contract。リリース B が本番に出てから）

- [x] 3.1 `src/modules/sync/__tests__/` に、`src/modules/sync/` のテストでないソースの import を読むテストを先に書いて RED にする（data-protection「同期と取り込みのサーバーの処理は名前の照合を使わない」）
- [x] 3.2 `SUPPORTED_SYNC_PROTOCOL_VERSIONS` を `[2]` にし、`SyncPushService` から版 1 の名前の照合の経路と版 1 用の patch を消す。版 1 のテストを `CLIENT_TOO_OLD` のテストに替える（sync「版 1 の同期は CLIENT_TOO_OLD で断る」）
- [x] 3.3 `DataMergeService` から名前でのタグのまとめ（`findOwnTagIdByName`・`rememberOwnTag`）を消す（sync「サーバーはゲストのタグを名前でまとめない」）。3.1 が GREEN になる
- [x] 3.4 Issue #299 の依存に「#62 O11（サーバーファーストの分岐の削除）」を足す（design の D6。GitHub への書き込みなので、段階 3 の PR を出すときにリーダーがする）。`docs/design-doc.md` の同期の節と `docs/features/offline-support.md` の取り込みの節に、完了・取り消しの `itemIds` と、取り込みのタグのまとめが端末に移ったことを書く
- [ ] 3.5 `npm run lint`・`npm run typecheck`・`npm run test:run`・`npm run test:db`・`npm run build`・`npm run test:e2e:local`
