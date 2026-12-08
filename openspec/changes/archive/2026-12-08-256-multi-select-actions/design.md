# Design: 商品の長押しで選ぶモードと一括の操作

Issue: #256。振る舞いは specs、決めたことの理由は proposal の「決めたこと」。

## 置き場所と依存の向き

すべてクライアント（画面とフック）。サーバー・DB・Dexie のスキーマ・同期の仕組みは変えない。

| 置くもの | 場所 | 層・依存 |
|---------|------|---------|
| 長押しの判定 `useLongPress` | `src/hooks/useLongPress.ts` | React だけに依存。データに触らない |
| ヒントを閉じたかどうか | `src/hooks/useLongPressHint.ts`（localStorage のキー `shopping-memos:long-press-hint-dismissed`。読み書きの例外は捕まえ、読めなければ出す・書けなければその場で消すだけにする） | ブラウザの localStorage だけ |
| 選ぶ状態（選んだ ID・一覧にないものを外す・0 件で抜ける） | `src/components/features/items/useItemSelection.ts` | 純粋な state。データに触らない |
| 一括の操作 `useBulkItemActions` | `src/hooks/data/useBulkItemActions.ts` | `useItemMutations`・`useTagMutations`・`useCatalogSource` を使う（catalog のフックだけ。shopping・identity は呼ばない） |
| タグの名前でのつけ替えの計算 | `src/modules/catalog/domain/services/tagMapping.ts`（純粋関数。`domain/services/` は新しく作る） | domain。import は型だけ |
| バー・移動のシート・タグのシート・ヒント | `src/components/features/items/{SelectionActionBar,MoveGroupSheet,BulkTagSheet,LongPressHint}.tsx` | 上のフックと `components/ui`（BottomSheet・ConfirmDialog） |
| 画面のつなぎ | `src/app/page.tsx` | 上を組み立てる。リストを作るのは URL を作って `router.push` するだけ |
| 初めの選択 | `src/app/lists/new/page.tsx`・`ItemSelector.tsx`（`initialSelectedIds` を足す） | shopping の画面。catalog の画面からは URL だけでつながる |

## useLongPress

- Pointer Events（`onPointerDown`・`onPointerMove`・`onPointerUp`・`onPointerCancel`・`onPointerLeave`）で、タッチとマウスを 1 つの経路で扱う。マウスは `button === 0` だけ
- 押し始めの位置を覚え、`pointermove` で 10px を超えたらタイマーを止める（Issue のコメントの「touchmove で取り消す」に当たる。スクロールで起きる `pointercancel` でも止める）
- 成立したら「直前に長押しした」印を立て、`onClickCapture` でその次の click を `preventDefault`・`stopPropagation` して印を消す。次の `pointerdown` でも印を消す（click が来なかったときに残さない）
- 押している間と成立の直後は `onContextMenu` を `preventDefault` する（モバイルの長押しのメニューを出さない）
- 返すのは要素に広げる handler の束。時間（500ms）と動きの幅（10px）は引数で変えられる（テストで使う）

## 選ぶ状態

- `selectedIds: string[]`（選んだ順）。`isSelecting = selectedIds.length > 0`
- 一覧（`filteredItems`）の ID の並びが変わったら、一覧にない ID を `selectedIds` の state そのものから外す（描画中の state の更新の形。派生の値で隠すだけだと、絞り込みを戻したときにまた選ばれるため）。表示中のグループが変わったら空にする。0 件になれば選ぶモードでなくなる
- 一括の操作の処理中（`isRunning`）は、商品のタップ・長押しを受けず、バー・ダイアログ・シートのボタンを無効にする。処理中は一覧から消えていく商品を外す処理も止め、終わったら空にする
- Esc は `isSelecting` で、シートもダイアログも開いていないときだけ選ぶモードを抜ける（`BottomSheet` も window で Escape を聞くので、開いている間は選ぶモードの handler を外す）
- 選ぶモードの商品のカードは `aria-pressed` で選んだかを表し、`data-testid="item-card-<id>"` はそのまま（E2E から使う）

## 一括の操作（useBulkItemActions）

1 件ずつの操作を `for … of` で順に `await` する（並べて送らない。サーバーへの同時の呼び出しを増やさず、ローカルファーストのキューの順を選んだ順に保つ）。各操作は失敗の数（移動は 2 種類）を返し、画面がトーストを出して選ぶモードを抜ける。例外は商品ごとに捕まえて数え、`console.error` に残す。

実行中の印を `useRef` に持ち、実行中に呼ばれた操作は何もせずに返す（二度押しで 2 回走らせない）。画面にも `isRunning` を返す。

### 削除

`deleteItem(id)` を順に呼ぶ。

### タグの一括付け

- 商品ごとに `tagIds ∪ 選んだタグ` を作り、増えないものは飛ばす。増えるものは `updateItem({ id, tagIds })`
- 足した結果が `REQUEST_LIMITS.tagIds`（50）を超える商品は書かずに失敗と数える（サーバーは 400 で断り、ローカルファーストは push で断られ続けるため）
- ゲストの `catalogRepository.updateItem` は、今 `memo`・`groupId` をキーが無くても `undefined` で `update` に渡し、Dexie がそのキーを消す（メモが消える）。入力にキーがあるときだけ書くように直す（`"memo" in fields`）。`ItemForm` はメモを消すとき `memo: undefined` をキーごと渡すので、今の動きは変わらない
- 選んだ商品は表示中のスコープのものだけ（選ぶ状態の規則）なので、選べるタグも同じスコープ。サーバーの `updateItem` の `areTagsInScope` に当たらない
- 新しいタグはシートの「追加」で `createTag({ name, groupId: 表示中 })` を呼ぶ。同じ名前は今のタグの一覧から探して作らない（`ItemForm` と同じ）

### グループの移動

1. 移動先のタグを読む。サーバー: `utils.catalog.getTags.fetch({ groupId })`。端末の DB: `queryTags(store.db, { groupId })`
2. 選んだ商品のタグの名前（表示中のスコープのタグの一覧で ID → 名前）を集め、`tagMapping` で「名前 → 移動先のタグ ID」を作る。足りない名前は `createTag({ name, groupId: 移動先 })` で 1 回ずつ作る。作れなかった名前のタグを持つ商品は、移さずに「移動できなかった」と数える（タグの情報を黙って落とさない）
3. 商品ごとに `createItem({ name, quantity, memo, tagIds: 移動先の ID, groupId: 移動先 })`、成功したら `deleteItem(元の ID)`。作成の失敗は元を消さずに「移動できなかった」と数える。作成のあとの削除の失敗は「移動先にできたが元を消せなかった」と別に数え、別の文言で知らせる（やり直して移動先に 2 つ作らせないため）

- 認可はサーバーの今の `createItem`（`verifyGroupMembership`・`areTagsInScope`）と `createTag`（`verifyGroupMembership`）が守る。クライアントは入っているグループだけを出すが、それは守りではない
- **移動はサーバーファーストだけで出す**（`useCatalogSource` の `mode === "server"`）。ローカルファーストでは作成と削除がどちらも端末の DB で成功してキューに入り、失敗は push のときにわかる。SyncEngine は断られた操作を failed にして残りを送るので、作成が断られ（移動先のタグが消された・オフラインの間にグループから外された）削除だけが通ると、サーバーから商品が消える。作成が通ったのを確かめてから削除を積む仕組みは、この change では作らない（Non-goals）。ログイン直後のマージ前（mode が guest でサーバーのグループが見える）にも出さない
- 商品の ID は変わる。進行中のリストにある商品は「買いたいもの」に出ない（shopping の今の規則）ので、選んで移すことはない
- 移動先のグループの進行中のリストに同じ名前の商品があると、移した商品は移動先の「買いたいもの」に出ない（shopping の今の規則のまま。受け入れる）

## サーバーの一括の API を足さない理由

- 新しい手続きを足すと、メンバーの確かめ・タグのスコープ・同期の記録（`syncOperations`）を、もう一度正しく書く必要があり、漏れたときの影響が大きい
- 件数は人の手で選んだ数（数件〜数十件）で、1 件ずつの往復で足りる。catalog の変更は回数の制限の対象でない（rate-limit の spec）
- ローカルファーストは書き込みが端末の DB で、送るのは `sync.push` のまとめて送る仕組み。一括の API があっても使い道がない
- 遅さが問題になったら、別の Issue でサーバーの一括の API を検討する

## トースト（#259）

`useToast` は #259 で作る。実装（段階 2）は #259 が develop に入ってから始め、その API に合わせて呼ぶ。この change では失敗の文言と、出す条件だけを決める。

## リストの作成画面

- `searchParams.get("itemIds")` をカンマで分け、`itemId` を足し、重複を除く
- `ItemSelector` に `initialSelectedIds` を足し、`existingItems` にある ID だけで初めの state を作る。`existingItems` が読み込みで後から届くので、初めて空でない一覧が届いたときに 1 回だけ当てる
- `existingItems` の ID の並びが変わったら、一覧にない ID を `selectedIds` の state から外す（件数の表示と「0 件なら送らない」の判定を合わせるため。送るときに絞るだけにしない）

## 決めたこと（実装のとき。2026-12-08）

1. **移動で元の商品を消しても、進行中のリストと購入履歴は壊れない。対象から外す処理は入れない**: リストの項目（サーバーの `list_items`・端末の `listItems`）は、商品の名前・数量・メモ・タグ ID の写しで、商品への参照（外部キー）を持たない。購入履歴は `purchasedAt` の入ったリストで、その項目も同じ写し。サーバーの `deleteItem` が触るのは `items` の行と、cascade で消える `item_tags` と、同期の記録だけ。そもそも進行中のリストに入っている商品と購入済みの商品は「買いたいもの」に出ないので、選べない
2. **移動先のタグはサーバーからだけ読む**: 移動はサーバーファーストだけで出すので、`useBulkItemActions` の移動は、サーバーファースト以外で呼ばれたら何も移さずすべて失敗と数える（端末の DB の経路は作らない）
3. **失敗のトーストの文言**: 「N 件の商品を<削除・移動・タグ付け>できませんでした」は #259 の `showError` で出す（後ろに「もう一度お試しください」が付く）。「移動先にできましたが、元の商品を消せませんでした」は、やり直すと移動先に 2 つできるので、`showToast`（tone: error）でそのまま出し、やり直しを勧めない。移動で両方あれば 1 つの知らせにつなげる（トーストは同時に 1 つだけのため）
4. **ItemSelector の一覧の変化**: 一覧にない商品を選んだ状態から外すのは、リストの作成画面に限らず `ItemSelector` を使う画面すべてで行う（消えた商品を送らないため）

## DB の変更

なし（expand・contract とも無い）。リリースの手順への影響もない。

## テスト

- `useLongPress`: fake timers と `fireEvent.pointerDown/Move/Up`・`click`（jsdom）
- `useBulkItemActions`: 3 つのモードの mutation をモックして、呼ぶ順・引数・失敗の数を確かめる。ローカルファーストのキューは `catalogRepository` の既存のテストの形（fake-indexeddb）で 1 本
- `tagMapping`: 純粋関数のテスト
- 画面: `src/app/__tests__/page.test.tsx`（選ぶモード・バー・ダイアログ・ヒント）、`src/app/lists/new/__tests__/`（初めの選択）
- E2E: ゲスト（Chromium と Mobile Chrome）で長押し（マウス・タッチ）→ 削除・タグ・リストを作る、ログイン中（`e2e/auth/`）でグループの移動。Playwright にタッチの長押しの操作は無いので、Mobile Chrome では `dispatchEvent` で `pointerdown`（`pointerType: "touch"`）を送り、待ってから `pointerup` を送る
