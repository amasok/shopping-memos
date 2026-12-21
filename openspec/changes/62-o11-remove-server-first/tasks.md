# Tasks

各タスクは RED → GREEN → REFACTOR の順。かっこ内は、そのタスクでテストを書く specs の Scenario。ブランチは `refactor/62-o11-remove-server-first`。O10（文書）とは別のコミットにする。DB の migration はない。

## 1. フラグと drain を消す

- [ ] 1.1 `src/contexts/__tests__/AuthContext*.test.tsx` のフラグを切り替えるテストを、フラグなしの形に直し、フラグが false の場合のテストを消す。`AuthContext.tsx` から `isLocalFirstEnabled` の分岐を消す（auth「オフラインで開いたときのセッションの保持」の各 Scenario、「lastKnownUser の保存」「セッションが切れたときの扱い」「ログアウトのときの端末の後始末」）
- [ ] 1.2 `SyncEngine.test.ts`・`SyncContext.test.tsx` の drain のテストを消し、ログイン中はいつも push と pull をする形にする。`SyncEngine.ts` の drain モードと `SyncContext.tsx` の分岐を消す（sync「同期のあとの所属グループのキャッシュ」の各 Scenario）
- [ ] 1.3 `useConnectivity.test.ts`・`ConnectionBanner*.test.tsx` のサーバーファーストの場合を消し、`useConnectivity.ts`・`useCatalogSource.ts` の `resolveCatalogMode` からフラグの引数を消す（sync「ログイン中のオフラインのバナー」「ヘッダーの同期の状態の表示」の各 Scenario）
- [ ] 1.4 `src/lib/featureFlags.ts` の `isLocalFirstEnabled` と、そのテストを消す

## 2. hook の tRPC の分岐を消す

- [ ] 2.1 `catalogLocalFirst.test.tsx`・`useItems.attack.test.tsx`・`listsBadge.attack.test.tsx`・`useHistoryMutations.test.tsx` などのサーバーの分岐を見るテストを消すか、ログイン中はユーザー DB を読み書きする形に直す。`useItems`・`useTags`・`useItemMutations`・`useTagMutations`・`useCatalogSource`（`refreshCatalog`）から tRPC の分岐を消す（catalog「ログインの状態によるカタログの読み書きの経路」「端末のタグの一覧」「リストに入れた商品の一覧からの除外」）
- [ ] 2.2 `useLists`・`useHistory`・`useListMutations`・`useHistoryMutations` から tRPC の分岐を消す（shopping「ログインの状態による買い物の読み書きの経路」「端末の DB でリストと同じ名前の未購入の商品も消すリストの削除」「選んだ商品を進行中のリストに追加する」「空のリストの作成」、ui-feedback「商品・タグ・リスト・履歴の書き込みに失敗したとき」、list-detail「リストから外した商品を元に戻す」「購入完了を元に戻す」）
- [ ] 2.3 `useBulkItemActions*.test.tsx` の移動のテストを消し、「グループを移動」がゲストでもログイン中でも出ないテストにする。`useBulkItemActions` の移動と、移動先のシート・バーのボタンを消す（catalog「商品を選ぶモード」の「ゲストにはグループを移動の操作を出さない」「ローカルファーストではグループを移動の操作を出さない」、「選んだ商品の削除」「選んだ商品へのタグの一括付け」）。`e2e/auth/multi-select-move.spec.ts` のコメントも直す

## 3. サーバーの tRPC の手続きとサービスを消す

- [ ] 3.1 tRPC のルーターのテストから、消す手続きのテストを消す。`catalog` ルーターから `getItems`・`getItem`・`createItem`・`updateItem`・`deleteItem`・`markItemAsPurchased`・`markItemAsUnpurchased`・`getTag`・`createTag`・`updateTag`・`deleteTag` を消し、`shopping` ルーターを消して `appRouter` から外す
- [ ] 3.2 `catalog.getTags` のサーバーでの名前の並べ替えをやめる（catalog「端末のタグの一覧」。サーバーは順を約束しない）
- [ ] 3.3 `ShoppingService`・`ShoppingSyncService`・`CatalogSyncService`・`writeWithSyncLog`、`catalogItemScope.ts` の `getListScope`・`deleteScopedItemsByName`、`shoppingCompletion.ts` の `deleteCatalogItemsWithList` と、それぞれのテスト（`*.db.test.ts` を含む）を消す。`sync.push` が使う関数は残す（shopping「同期で届いた履歴の取り消し」「同期で届いたチェック済みの商品がある買い物の完了」「チェック 0 件の完了の確認」、data-protection「名前で比べる処理は復号してからアプリで行う」の各 Scenario のテストが残って通ること）
- [ ] 3.4 消した手続きを呼ぶ E2E（`e2e/auth/group-data-isolation.spec.ts`・`merge-chunks.spec.ts` と `e2e/auth/fixtures/trpc-helpers.ts`）を、`sync.pull` か画面で確かめる形に直す

## 4. 移行用のコードと設定

- [ ] 4.1 `public/sw.js` と `e2e/offline/service-worker.spec.ts` の O-12 のテストを消す
- [ ] 4.2 `playwright.config.ts`・`scripts/e2e-local.sh`・`.github/workflows/ci.yml` の `NEXT_PUBLIC_LOCAL_FIRST` を消す。`e2e/auth/failure-feedback.spec.ts`・`e2e/offline/local-first.spec.ts` のフラグのコメントを直す
- [ ] 4.3 `AGENTS.md`（データの流れ・PWA）と `openspec/config.yaml` の `context`（データの持ち方は 2 通り）を直す

## 5. 確かめる

- [ ] 5.1 `rg "isLocalFirstEnabled|NEXT_PUBLIC_LOCAL_FIRST|trpc\.shopping|drain" src e2e scripts .github` が、残す意図のもの以外に当たらないこと
- [ ] 5.2 `npm run lint`・`npm run typecheck`・`npm run test:run`・`npm run test:db`・`npm run build`・`npm run test:e2e:local`

## archive のとき（タスクにしない。feature-design.md の「archive の手順」で）

- 同じコミットで、`openspec/changes/298-client-side-name-matching/specs/` の shopping・data-protection を書き換える。MODIFIED の当て先を「同期で届いた履歴の取り消し」「同期で届いたチェック済みの商品がある買い物の完了」「名前で比べる処理は復号してからアプリで行う」にし、tRPC の文と Scenario を外す。「端末の DB の履歴の取り消しと削除」「ローカルファーストの買い物の完了」の参照の名前も新しい名前にそろえる。`npm run spec:validate` を通す
