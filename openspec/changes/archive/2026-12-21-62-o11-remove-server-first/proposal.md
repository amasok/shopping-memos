# Proposal: サーバーファーストの分岐と移行用のコードを消す（#62 O11）

Issue: #62（https://github.com/amasok/shopping-memos/issues/62）の O11。設計の正は `docs/features/offline-support.md`（「フィーチャーフラグ NEXT_PUBLIC_LOCAL_FIRST」「既存の `/sw.js` からの移行」、R4 と O11 の行）。#298 の design の D6（サーバーファーストの tRPC に残る名前の照合は、O11 で経路ごと消す）。

**状態: 2026-12-21 にユーザーが承認。** 実装の PR は、R3（2026-12-21 に本番へ出した）から 2 週間安定したあと、**2027-01-04 より前には develop にマージしない**。

## Why

R3 で本番のフラグ `NEXT_PUBLIC_LOCAL_FIRST=true` を入れ、ログイン中もローカルファースト（端末の DB に書いて `sync.push`・`sync.pull` で同期）で動いている。サーバーファースト（ログイン中の画面が tRPC を直に呼ぶ経路）と、フラグが false のときの drain モードは、切り戻しのためだけに残してあった。O11 でこれを消す。

- #299（E2EE）では、サーバーが名前を読めないので、サーバーファーストはそもそも動かない。#298 の D6 で、#299 の前に O11 を済ませると決めた
- サーバーファーストの tRPC の手続き（完了・取り消し・履歴の削除・リストと商品の削除・`catalog.getItems` の除外と検索・`catalog.getTags` の並び）は、サーバーで名前を復号して比べている。経路ごと消すと、サーバーの名前の照合は `sync.push` の版 1（#298 の段階 3 で消す）だけになる
- `public/sw.js` は、O1 より前に入れた素通しの SW を端末から外すための、自分の登録を解除するだけの SW。R3 の安定を確かめたら消すと決めていた

## What Changes

### 消すもの（クライアント）

- フラグ `NEXT_PUBLIC_LOCAL_FIRST`（`src/lib/featureFlags.ts` の `isLocalFirstEnabled`）。ログイン中で merge が終わっていれば、いつもローカルファーストにする。呼び出し元（`useCatalogSource.ts`・`useConnectivity.ts`・`SyncContext.tsx`・`AuthContext.tsx`）の分岐を消す
- `SyncEngine` の drain モード（push だけを続けて未送信を送り切る）
- `src/hooks/data/` の tRPC の分岐: `useItems`・`useTags`・`useLists`・`useHistory`・`useItemMutations`・`useTagMutations`・`useListMutations`・`useHistoryMutations`・`useCatalogSource` の `refreshCatalog`（`catalog.getItems` の invalidate）
- 「買いたいもの」の選ぶモードの「グループを移動」（`useBulkItemActions` の移動と、移動先のシート）。サーバーファーストのときだけ出していて、本番（ローカルファースト）では出ていない
- `public/sw.js` と、その E2E（O-12）
- 設定・文書のフラグ: `playwright.config.ts`・`scripts/e2e-local.sh`・`.github/workflows/ci.yml` の `NEXT_PUBLIC_LOCAL_FIRST`、`AGENTS.md`・`openspec/config.yaml` の 3 通りのモードの説明

### 消すもの（サーバー）

- tRPC の手続き: `catalog` の `getItems`・`getItem`・`createItem`・`updateItem`・`deleteItem`・`markItemAsPurchased`・`markItemAsUnpurchased`・`getTag`・`createTag`・`updateTag`・`deleteTag`、`shopping` のルーターの全部（`getLists`・`getList`・`getListItems`・`createList`・`updateList`・`deleteList`・`addItemToList`・`addNewItemToList`・`removeItemFromList`・`checkItem`・`finishShopping`・`getHistory`・`getHistoryById`・`revertHistory`・`deleteHistory`）
- それだけが使うサービス: `ShoppingService`・`ShoppingSyncService`・`CatalogSyncService`・`writeWithSyncLog`、`catalogItemScope.ts` の `getListScope`・`deleteScopedItemsByName`、`shoppingCompletion.ts` の `deleteCatalogItemsWithList`
- `catalog.getTags` は残す（ゲストのデータの取り込みで、端末が自分の個人のタグを読む。#298 の段階 2）。ただし、サーバーでの名前の並べ替えはやめる（並べるのは端末）

### 残すもの

- `sync.push` の版 1 の名前の照合（`shoppingCompletion.ts` の `applyFinishPlan`・`applyRevertPlan`、`catalogItemScope.ts` の `findScopedCandidatesByNames` など）。#298 の段階 3（2027-01-20 以降）で消す
- `identity` のルーター（グループの管理はオンラインだけの tRPC のまま）と、`useGroupMembers` が使う `identity.getGroupMembers`
- `sync.getStatus`、`identity.inviteMember`・`acceptInvite`（クライアントから呼んでいないが、サーバーファーストの経路ではないので、この change の対象外）
- `activeListExclusion.ts`（端末の一覧の絞り込みで使う）

### 仕様（specs）

- catalog・shopping・sync・auth・data-protection・rate-limit・ui-feedback・list-detail の、フラグとサーバーファーストに触れる Requirement を書き換える
- OpenSpec 2.3 は、MODIFIED で Scenario を外せない。サーバーファーストの Scenario を持つ Requirement は、REMOVED にして、名前を変えた ADDED に置き換える（例: shopping「履歴の取り消し」→「同期で届いた履歴の取り消し」）
- REMOVED: catalog「サーバーファーストの買い物の変更の後のカタログ」「選んだ商品のグループの移動」「サーバーの商品の名前での検索」

## 影響するモード

- ゲスト: 変わらない
- ローカルファースト（本番のログイン中）: 変わらない（「グループを移動」はもともと出していない）
- サーバーファースト: なくなる。フラグを false にして前進デプロイする切り戻し（offline-support.md の R3 の戻し方）は使えなくなる。O11 のあとの切り戻しは、Vercel の Instant Rollback で O11 の前のデプロイに戻す（docs/operations/rollback.md）

## 古い端末

- R3 より前のビルドを開いたままの端末（SW のプリキャッシュ）は、ログイン中に `shopping.*`・`catalog.*` の tRPC を呼ぶ。O11 のあとは 404（NOT_FOUND）になり、画面の読み書きが失敗する
- 推奨: O11 のリリースで、`MIN_CLIENT_RELEASE` を R3 のビルドの時刻にして、R3 より前の端末を強制更新する（O1b の仕組み。強制更新は未送信の変更を失わない）。設定はリリースのときにリーダーがユーザーに確かめる

## #298 との関係

- #298 の change（未 archive。段階 3 で archive）の specs は、shopping「履歴の取り消し」「チェック済みの商品がある買い物の完了」「端末の DB の履歴の取り消しと削除」「ローカルファーストの買い物の完了」と data-protection「名前で比べる処理は暗号化しても同じ結果になる」を MODIFIED にしていて、tRPC の Scenario を含む
- この change を先に archive すると、前の 2 つ（と data-protection）は名前が変わり、#298 の MODIFIED の当て先がなくなる。そのため、**この change の archive のコミットで、#298 の specs も書き換える**（当て先を新しい名前にし、tRPC の文と Scenario を外す。`sync.push` の振る舞いは変えない）。#298 の承認済みの内容のうち、tRPC の部分だけを消すことになる

## Non-goals

- `sync.push` の版 1 の名前の照合を消すこと（#298 の段階 3）
- 「グループを移動」をローカルファーストで作り直すこと（要るなら別の Issue）
- 同期の振る舞いを offline-support.md から `openspec/specs/` に移すこと（feature-design.md の例外の終わり。O10 の文書の更新と合わせて別に行う）
- DB の変更（migration はない）

## ユーザーが決めたこと（2026-12-21）

1. 「グループを移動」は消す（本番では出ていない。作り直すなら別の Issue）
2. #298 の承認済みの specs から、tRPC の部分を外してよい（この change の archive のときに書き換える）
3. O11 のリリースで `MIN_CLIENT_RELEASE` を上げて、R3 より前の端末に更新を求める
