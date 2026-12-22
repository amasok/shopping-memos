# Tasks

各タスクは RED → GREEN → REFACTOR の順。かっこ内は、そのタスクでテストを書く specs の Scenario。ブランチは `refactor/62-o11-remove-server-first`。O10（文書）とは別のコミットにする。DB の migration はない。

## 1. フラグと drain を消す

- [x] 1.1 `src/contexts/__tests__/AuthContext*.test.tsx` のフラグを切り替えるテストを、フラグなしの形に直し、フラグが false の場合のテストを消す。`AuthContext.tsx` から `isLocalFirstEnabled` の分岐を消す（auth「オフラインで開いたときのセッションの保持」の各 Scenario、「lastKnownUser の保存」「セッションが切れたときの扱い」「ログアウトのときの端末の後始末」）
- [x] 1.2 `SyncEngine.test.ts`・`SyncContext.test.tsx` の drain のテストを消し、ログイン中はいつも push と pull をする形にする。`SyncEngine.ts` の drain モードと `SyncContext.tsx` の分岐を消す（sync「同期のあとの所属グループのキャッシュ」の各 Scenario）
- [x] 1.3 `useConnectivity.test.ts`・`ConnectionBanner*.test.tsx` のサーバーファーストの場合を消し、`useConnectivity.ts`・`useCatalogSource.ts` の `resolveCatalogMode` からフラグの引数を消す（sync「ログイン中のオフラインのバナー」「ヘッダーの同期の状態の表示」の各 Scenario）
- [x] 1.4 `src/lib/featureFlags.ts` の `isLocalFirstEnabled` と、`src/lib/__tests__/featureFlags.test.ts` のその describe を消す（`isPasskeyEnabled` とそのテストは残す）

## 2. hook の tRPC の分岐を消す

- [x] 2.1 `catalogLocalFirst.test.tsx`・`useItems.attack.test.tsx`・`listsBadge.attack.test.tsx`・`useHistoryMutations.test.tsx` などのサーバーの分岐を見るテストを消すか、ログイン中はユーザー DB を読み書きする形に直す。`useItems`・`useTags`・`useItemMutations`・`useTagMutations`・`useCatalogSource`（`refreshCatalog`）から tRPC の分岐を消す（catalog「ログインの状態によるカタログの読み書きの経路」「端末のタグの一覧」「リストに入れた商品の一覧からの除外」）
- [x] 2.2 `useLists`・`useHistory`・`useListMutations`・`useHistoryMutations` から tRPC の分岐を消す（shopping「ログインの状態による買い物の読み書きの経路」「端末の DB でリストと同じ名前の未購入の商品も消すリストの削除」「選んだ商品を進行中のリストに追加する」「空のリストの作成」、ui-feedback「商品・タグ・リスト・履歴の書き込みに失敗したとき」、list-detail「リストから外した商品を元に戻す」「購入完了を元に戻す」）
- [x] 2.3 `useBulkItemActions*.test.tsx` の移動のテストを消し、「グループを移動」がゲストでもログイン中でも出ないテストにする。`useBulkItemActions` の移動と、移動先のシート・バーのボタンを消す（catalog「商品を選ぶモード」の「ゲストにはグループを移動の操作を出さない」「ローカルファーストではグループを移動の操作を出さない」、「選んだ商品の削除」「選んだ商品へのタグの一括付け」「一括の操作の処理中」「選んだ商品の削除とタグの一括付けの一部の失敗」）。`e2e/auth/multi-select-move.spec.ts` は、移動のテストを消し、残すテストの準備（`catalog.createItem`）を画面か `sync.push` に替える

## 3. サーバーの tRPC の手続きとサービスを消す

- [x] 3.1 tRPC のルーターのテストから、消す手続きのテストを消す。`catalog` ルーターから `getItems`・`getItem`・`createItem`・`updateItem`・`deleteItem`・`markItemAsPurchased`・`markItemAsUnpurchased`・`getTag`・`createTag`・`updateTag`・`deleteTag` を消し、`shopping` ルーターを消して `appRouter` から外す
- [x] 3.2 `catalog.getTags` を `CatalogSyncService` を通さない形にする（`tagRepository.findMany` を直に呼び、`verifyGroupMembership` は残す）。サーバーでの名前の並べ替えをやめる（catalog「端末のタグの一覧」。サーバーは順を約束しない）
- [x] 3.3 `ShoppingService`・`ShoppingSyncService`・`CatalogSyncService`・`writeWithSyncLog`、`catalogItemScope.ts` の `getListScope`・`deleteScopedItemsByName`、`shoppingCompletion.ts` の `deleteCatalogItemsWithList` と、それぞれのテスト（`*.db.test.ts` を含む）を消す。`DrizzleItemRepository`（名前で照合する `findMany` の `searchText`・`create`・`update`・`markAs*`・`findById`・`canAccess`）と `DrizzleTagRepository`（`create`・`update`・`findById`・`canAccess`）、catalog・shopping の tRPC の入力の schema のうち、使われなくなるものも消す（`sync.push`・`sync.merge`・`sync.pull`・`catalog.getTags` が使うものは残す）。`src/infrastructure/db/__tests__/field-encryption{,.attack}.db.test.ts` の、消す処理（`deleteScopedItemsByName`・商品の検索・タグの並び）の Scenario のテストを消す。消す前に、`ShoppingService` のテストにしかない完了・取り消しの振る舞い（「全部チェック済みならリストの商品はすべて残る」「完了したリストに購入日時と場所が入る」、取り消しの「ほかのスコープの購入済みの『牛乳』は変わらない」）を `src/modules/sync/__tests__/sync-push.db.test.ts` に移す。`sync.push` が使う関数は残す（shopping「同期で届いた履歴の取り消し」「同期で届いたチェック済みの商品がある買い物の完了」「チェック 0 件の完了の確認」、data-protection「名前で比べる処理は復号してからアプリで行う」の各 Scenario のテストが残って通ること）
- [x] 3.4 消した手続きを呼ぶテストを直す
  - E2E の確かめ（`e2e/auth/group-data-isolation.spec.ts`・`merge-chunks.spec.ts`・`passkey.spec.ts`・`merge-foreign-id.spec.ts`・`session-unknown-merge.spec.ts`・`guest-merge-pending.spec.ts`・`guest-merge-lifecycle.spec.ts` と `e2e/auth/fixtures/trpc-helpers.ts`）を、`sync.pull` か画面で確かめる形にする
  - `e2e/auth/login.spec.ts` のログアウトの後の 401 の確かめは、残る保護された手続き（`catalog.getTags` か `identity.getGroups`）に替える（404 にしない）
  - `src/infrastructure/trpc/__tests__/batch-split.test.tsx` は、残る query に替える（バッチの分割を確かめるテストなので消さない）

## 4. 移行用のコードと設定

- [x] 4.1 `public/sw.js` と `e2e/offline/service-worker.spec.ts` の O-12 のテストを消す
- [x] 4.2 `playwright.config.ts`・`scripts/e2e-local.sh`・`.github/workflows/ci.yml` の `NEXT_PUBLIC_LOCAL_FIRST` を消す。`e2e/auth/failure-feedback.spec.ts`・`e2e/offline/local-first.spec.ts` のフラグのコメントを直す
- [x] 4.3 `AGENTS.md`（データの流れ・PWA）、`openspec/config.yaml` の `context`（データの持ち方は 2 通り）、`docs/design-doc.md` のフラグの説明を直す
- [x] 4.4 O11 のリリースの手順に、`MIN_CLIENT_RELEASE`（Vercel の環境変数）を R3 のビルドの時刻（R3 の本番の `/api/version` の `buildTime`）にして、R3 より前の端末に更新を求めることを書く（`docs/features/offline-support.md` の O11 の行とリリースの手順。O10 のコミット）。値の設定はリリースのときにリーダーがユーザーに確かめて行う（コードの変更はない。強制更新の仕組みは O1b のもの）

## 5. 確かめる

- [x] 5.1 `rg "isLocalFirstEnabled|NEXT_PUBLIC_LOCAL_FIRST|trpc\.shopping|drain" src e2e scripts .github` と `rg "\"(shopping|catalog)\.\w+\"" src e2e` が、残す意図のもの以外に当たらないこと
- [x] 5.2 `npm run lint`・`npm run typecheck`・`npm run test:run`・`npm run test:db`・`npm run build`・`npm run test:e2e:local`

## archive のとき（タスクにしない。feature-design.md の「archive の手順」で）

#298 の change（段階 3 で archive）と、どちらが先に archive されるかで手順が違う。どちらでも、archive の前後で `openspec/specs/` の差分を見て、#298 の ID の Scenario（「同期で届いた取り消しは操作の ID の商品だけを未購入に戻す」など）が残り、tRPC の Scenario が戻っていないことを確かめる。

**予定どおり、この change が先のとき（2027-01-04 以降。#298 の段階 3 は 2027-01-20 以降）**

同じコミットで、`openspec/changes/298-client-side-name-matching/specs/` を次のように書き換え、`npm run spec:validate` を通す。

- shopping: MODIFIED「履歴の取り消し」「チェック済みの商品がある買い物の完了」を、REMOVED「同期で届いた履歴の取り消し」「同期で届いたチェック済みの商品がある買い物の完了」と、名前を変えた ADDED にする（下の最後の箇条書き）。本文から「tRPC では、…とする。sync.push では、」の部分を外す。次の Scenario を外す
  - 取り消し: 「リストの商品と同じ名前の購入済みの商品を未購入に戻す」「購入履歴でないリストは取り消せない」「使えないリストや削除したリストは tRPC で取り消せない」「確認の後に使えなくなった履歴は取り消さない」「取り消しの途中で失敗したら何も反映しない」（#298 の「同期で届いた取り消しが途中で失敗したら何も反映しない」と重なるため）
  - 完了: 「チェック済みの商品と同じ名前の商品を購入済みにする」「同じ名前の購入済みの商品の購入日時は変えない」「完了済みのリストは完了できない」「使えないリストや削除したリストは tRPC で完了できない」「確認の後に使えなくなったリストは完了しない」
  - 「端末の DB の履歴の取り消しと削除」「ローカルファーストの買い物の完了」の本文の参照を、新しい名前にそろえ、「（今の tRPC の `deleteHistory` と同じ範囲）」を外す
- data-protection: MODIFIED の当て先を「名前で比べる処理は復号してからアプリで行う」に変え、「リストと一緒に同じスコープの同じ名前の商品を削除する」「名前で消す間に名前を変えた商品は消さない」を外し、「買い物を終えると…」の WHEN から tRPC を外す
- この change の archive のあとの main の spec には、名前で照合する Scenario（「リストの商品と同じ名前の購入済みの商品を未購入に戻す」「チェック済みの商品と同じ名前の商品を購入済みにする」「同じ名前の購入済みの商品の購入日時は変えない」）と、sync.push の文に替えた「取り消しの途中で失敗したら何も反映しない」が残る。MODIFIED は今の Scenario を落とせないので、#298 でこれらを外すには、shopping の 2 つを MODIFIED ではなく REMOVED と名前を変えた ADDED にする（「取り消しの途中で失敗したら何も反映しない」は #298 の「同期で届いた取り消しが途中で失敗したら何も反映しない」と重なるので、#298 の方にまとめる）

**逆に、#298 が先に archive されたとき**

この change の ADDED のうち、#298 が書き換えた Requirement（shopping「同期で届いた履歴の取り消し」「同期で届いたチェック済みの商品がある買い物の完了」と、MODIFIED の「端末の DB の履歴の取り消しと削除」「ローカルファーストの買い物の完了」、data-protection「名前で比べる処理は復号してからアプリで行う」）を、archive 済みの #298 の内容から作り直す（ID の Scenario と `itemIds` の文を残し、上に挙げた tRPC の Scenario と文だけを外す）。そのあとで archive する。
