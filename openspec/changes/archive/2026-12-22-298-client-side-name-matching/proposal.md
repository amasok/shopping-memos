# Proposal: サーバーが名前で突き合わせている処理を、端末側に移す（#298）

Issue: #298（https://github.com/amasok/shopping-memos/issues/298）

**状態: 2026-12-21 にユーザーが承認。**

## Why

E2EE（#299・#300）にすると、サーバーはアイテム名・タグ名を読めなくなる。いまのサーバーには、名前で突き合わせている処理が残っている。

- 同期（`sync.push`）で届いた買い物の完了（`finishShopping`）・履歴の取り消し（`revertHistory`）は、サーバーが、リストの商品と同じ名前のカタログの商品を探して購入済み・未購入にする（`applyFinishPlan`・`applyRevertPlan` → `findScopedCandidatesByNames` → `catalogMatch.ts` の `matchByNameInScope`）
- ゲストのデータの取り込み（`sync.merge`）は、サーバーが、ゲストのタグと同じ名前の自分のタグを探してまとめる（`DataMergeService.ts` の `findOwnTagIdByName`）

ローカルファースト（本番は `NEXT_PUBLIC_LOCAL_FIRST=true`）の端末は、完了・取り消しの照合をすでに端末の DB でしている。サーバーは同じ照合を名前でやり直しているだけなので、端末が選んだ商品の ID を操作に入れて送れば、サーバーは名前を読まずに済む。

## What Changes

- **完了・取り消しの操作に、端末が選んだカタログの商品の ID を入れる**（design の D2）
  - `finishShopping` の patch に `itemIds`（端末で購入済みにした商品の ID）と `checkedEntryIds`（照合に使ったチェック済みのリストの商品の ID）、`revertHistory` の patch に `itemIds`（端末で未購入に戻した商品の ID）を足す
  - 完了は、`checkedEntryIds` がサーバーのチェック済みの商品と違えば conflict（`stale`）にする（ほかの端末でチェックが変わった後に、リストから外す商品と購入済みにする商品がずれないように）
  - サーバーは、名前を読まずに、`itemIds` のうち「リストと同じスコープ・論理削除されていない・未購入（取り消しは購入済み）・操作の時刻より新しく書き換えられていない」商品だけを書き換える。これまでどおり 1 つの操作を 1 つのトランザクションで当てる
- **同期のプロトコルの版を 2 に上げる**（design の D4）。版 2 の完了・取り消しは `itemIds` が要る。移行の間（段階 1〜2）は版 1 も受け付けて名前で照合し（`itemIds` が付いていても使わない）、最後の段階で版 1 を断る（版 2 が本番に出てから 30 日待つ予定だったが、全員がログインし直したことをユーザーが確かめ、2026-12-22 に待ちを外した。`CLIENT_TOO_OLD`。古い端末は強制の更新に進む）
- **端末に残っている古い形の操作は、送る前に ID を補う**（design の D4）。更新の前に積んだ `itemIds` のない完了・取り消しは、送る前に端末の DB で同じ名前・同じグループの商品の ID を入れる（いまのサーバーの名前の照合と同じ結果になる）
- **ゲストのデータの取り込みで、タグを名前でまとめるのは端末でする**（design の D5）。端末は、取り込みの前に自分の個人のタグを読み、ゲストのタグと名前で突き合わせ、同じ名前のタグは送らずに既存のタグの ID に付け替えてから送る。最後の段階で、サーバーの名前でのまとめをやめる
- 段階に分けて実装する（tasks.md）。段階 1（サーバーの expand）→ 段階 2（端末の切り替え）→ 段階 3（サーバーの contract）を、それぞれ別のリリースで出す。DB の migration はない

## 影響するモード

- **ローカルファースト（ログイン中・フラグ true。本番）**: 完了・取り消しの同期の操作の中身と、取り込みの前のタグの読み込みが変わる。画面の振る舞いは変わらない。サーバーで当たる商品は、同じスコープに同じ名前の商品が複数あって端末とサーバーの行がずれているときだけ、名前の照合と違いうる（端末が書き換えた商品だけになる）
- **サーバーファースト（ログイン中・フラグ false）**: tRPC の完了・取り消し・履歴の削除・リストと商品の削除は、この change では名前の照合のまま（design の D6。#62 O11 でサーバーファーストごと消す）。ゲストのデータの取り込みのタグのまとめ（端末に移す）だけが当たる
- **ゲスト**: 変わらない（端末の DB だけで、もともとサーバーを使わない）

## 対象外（Non-goals）

- #85（`list_items` に `sourceItemId` を持たせる）。この change は、端末の照合を名前のまま使う（design の D1）
- サーバーファーストの tRPC の名前の照合（`ShoppingService` の完了・取り消し、`shopping.deleteHistory` の `deleteScopedItemsByName`、`deleteCatalogItemsWithList`、`catalog.getItems` の `excludeItemsInActiveLists` と `searchText`、タグの一覧のサーバーの並び）。サーバーファーストの分岐は #62 O11 で消す。E2EE（#299）の前に O11 を済ませる（design の D6）
- 名前での検索の画面（いまはない。作るときは端末で、domain の `nameMatches` を使う。design の D7）
- E2EE そのもの・鍵の仕組み・MCP（#304）のための鍵の預け入れ（#299 で設計する）
- 取り込み（`sync.merge`）のエラーのメッセージに入る名前（#299 で扱う）

## ユーザーが決めたこと

- E2EE は #297 → #298 → #299 → #300 の順に進める（#299 のコメント、2026-12-20）
- #85 はこの change に含めず、#298 の後に、要るなら別の change でする（design の D1。2026-12-21）
- サーバーファーストの tRPC の名前の照合は、この change では触らず、#62 O11 でサーバーファーストごと消す。#299 の前に O11 を済ませる（design の D6。2026-12-21）
- 取り込みの前に自分のタグを読むのは、取り込みの直前に今ある `catalog.getTags`（個人）を呼ぶ形にする（design の D5。2026-12-21）

## Impact

- コード: `src/modules/sync/application/pushPatches.ts`・`SyncPushService.ts`・`DataMergeService.ts`、`src/modules/shopping/application/services/shoppingCompletion.ts`、`src/shared/schemas/sync.ts`（版）、`src/infrastructure/local/shoppingRepository.ts`、`src/infrastructure/sync/SyncEngine.ts`（送る前の補い）、`src/contexts/DataMergeContext.tsx`、domain の純粋関数（ゲストのタグの付け替え）
- DB: 変更なし
- API: `sync.push` の版 2（`itemIds`）。段階 3 で版 1 を断る
- 運用: 段階ごとに develop → main のリリースを分ける（段階 1 が本番に出てから段階 2 を出す）
