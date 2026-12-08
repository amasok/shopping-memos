# Design: リストの作成画面で、入力した商品を落とさず、一覧を選びやすくする

## 置き場所

- 変えるのは画面の部品だけ。`src/components/features/items/ItemSelector.tsx` と `src/app/lists/new/page.tsx`。domain・infrastructure・tRPC・同期は変えない
- `ItemSelector` は、リストの作成画面（`/lists/new`）とリストの詳細の「アイテムを追加」のシート（`src/app/lists/detail/page.tsx`）の 2 か所で使う。どちらにも同じ直しが当たる
- DB の変更はない（expand / contract なし）

## ItemSelector

### 入力中の商品の自動確定

- `handleSubmit` の頭で、名前（`trim()` 後）が空でなければ、今の `handleAddNewItem` と同じ形の `NewItemInput` を作り、`newItems` の末尾に足して送る配列にする。同時に `setNewItems` で状態にも足し、フォームを空にする（proposal の決めたこと 2）
- 送る配列は、状態を待たずにその場で組み立てたもの（`[...newItems, pending]`）を `onSubmit` に渡す（`setState` の反映を待たないため）
- 件数（`totalCount`）は `selectedIds.length + newItems.length + (name.trim() ? 1 : 0)`

### 新しい商品の印と途中の失敗

- 状態の `newItems` の要素に、画面の中だけの `key`（増えていく数）を持たせる。`onSubmit` には今の `NewItemInput`（`key` なし）を渡すので、呼び出し側（`page.tsx`・`detail/page.tsx`）の形は変えない
- 送るときに、送った要素の `key` の並びを控える。`PartialSubmitError` を受けたら、控えた並びの先頭から `doneNewItemCount` 件の `key` を持つ要素だけを状態から外す。今の `prev.slice(doneNewItemCount)` をやめる
- 送信中（`isSubmitting`）は「外す」ボタンを `disabled` にする。リストの `key` も配列の位置ではなくこの `key` にする

### ボタンの文言

- 新しい props `emptySubmitLabel?: string` を足す。渡されていれば、件数 0 のときにこの文言で押せる（空で送る）。渡されていなければ「商品を選ぶか名前を入力」で押せない
- `/lists/new` だけが `emptySubmitLabel="空のリストを作成"` を渡す。リストの詳細のシートは渡さない（今のとおり 0 件では押せない）
- 件数 0 で押したときの `onSubmit` は `{ selectedItemIds: [], newItems: [] }`。`/lists/new` の `handleSubmit` は今のまま `createList({ itemIds: [] })` を呼び、空のリストができる

### 一覧とボタン

- 一覧の `ul` から `max-h-52 overflow-y-auto` を外す
- 送信のボタンの行を `sticky bottom-0` にし、下に背景（白）と上の余白を付けて、流れてきた一覧が透けないようにする。ホームの横棒（`env(safe-area-inset-bottom)`）の分も下に空ける
  - 作成画面: ページのスクロールに対して下端に留まる（`AppLayout` の `showBottomNav={false}` なので下のナビとは重ならない）
  - 追加のシート: `BottomSheet` の本文（スクロールする要素）に対して下端に留まる。シートの本文のスクロールは 1 つだけになる
- 44px: 数量の ± を `h-11 w-11`、絞り込みのチップと新しい商品のタグのチップ・「タグの追加」に `min-h-11`（幅が 44px に満たない短い名前には `min-w-11`）、新しい商品の「外す」を `h-11 w-11`（アイコンの大きさは今のまま）

## /lists/new

- `itemIds`・`itemId` を読んだあと、並びのまま重なりを除いて `REQUEST_LIMITS.itemIds`（500）件で切る。`ItemSelector` の `pickExisting` は今のまま（一覧にない ID を除く）
- `emptySubmitLabel="空のリストを作成"` を渡す

## テスト

- 単体（`src/components/features/items/__tests__/`）: 自動確定・文言・送信中の「外す」・途中の失敗の照らし合わせ・44px のクラス・一覧に `max-h` がないこと
- `src/app/lists/new/__tests__/`: `itemIds` の 500 件の上限、空のリストの作成（`createList` に `itemIds: []`）
- E2E（`e2e/list-creation.spec.ts`）: 名前を入れたまま作成するとリストに入る、空のリストを作れる、30 件の一覧でも作成のボタンが画面の中に見える、± とチップの大きさ（Mobile Chrome でも流れる）
- jsdom では大きさとスクロールを測れないので、大きさと「画面の中に見える」は E2E で確かめ、単体ではクラスで確かめる

## 決めたこと

proposal の「決めたこと」1〜9 のとおり。
