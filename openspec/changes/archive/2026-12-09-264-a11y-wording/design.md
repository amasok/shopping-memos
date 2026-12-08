# Design: Checkbox のフォーカスとラベルを直し、画面の用語をそろえる

## 置き場所

- 変えるのは画面だけ（`src/components/ui/Checkbox.tsx`、`src/components/features/items/{ItemForm,ItemSelector}.tsx`、`src/components/features/sync/DataMergeStatus.tsx`、`src/app/` の各画面）。domain・infrastructure・tRPC・同期・DB は変えない（expand / contract なし）
- 数量の表し方は `src/lib/format.ts`（新規）の `formatQuantity(quantity)`（`×<数量>`）と `withQuantity(name, quantity)`（数量 2 以上なら `<名前> ×<数量>`、1 なら名前だけ）にまとめる。画面の表し方なので `lib` に置き、domain には置かない
- 仕様は新しい capability `ui-conventions`（画面の共通の決まり: フォーカス・ラベル・用語・数量の表し方）に書く。`shopping` の spec のうち、画面の文言を引いている Requirement（チェック 0 件の完了・メニューからのリストの削除・入力中の新しい商品の自動確定・作成・追加のボタンの文言・新しい商品の送信中の操作）は、文言だけを変えて MODIFIED にする。Scenario の名前は、今のテストの名前と結び付いているので変えない

## Checkbox

- 入力（`peer sr-only`）の後ろの見た目の箱に `peer-focus-visible:ring-2 peer-focus-visible:ring-blue-500 peer-focus-visible:ring-offset-2` を付ける。色はアプリのほかのフォーカスのリング（`focus:ring-blue-500`）にそろえる
- id は `const autoId = useId(); const checkboxId = id ?? autoId`。`name` を id に使うのはやめる（同じ `name` の Checkbox が 2 つあると id が重なるため）。今 `name` を渡している呼び出し元はない
- ラベルは今のまま入力を包む（暗黙の結び付き）うえで、`htmlFor` も必ず付ける

## ItemForm・ItemSelector

- 名前とメモの入力の id を、それぞれのコンポーネントの中で `useId()` から作る（`${id}-name`・`${id}-memo`）。`data-testid` は変えない（E2E が使っている）

## 進み具合

- `src/app/lists/detail/page.tsx` のバーの外側の `div` に `role="progressbar"` と `aria-*` を付ける。見出しの「進捗」を「カゴに入れた」にする
- `src/app/lists/page.tsx` の「M/N 完了」を「カゴに入れた M/N」にする
- チェック済みの商品は、取り消し線と灰色のほかに、チェックボックスの状態（ネイティブの `checked`）と「カゴに入れた」の見出しの節で伝わっているので変えない。全部チェックしたときの緑の枠も「すべてカゴに入れました！」の文字があるので変えない

## 用語の表

直す場所の数は、`src/app`・`src/components` の `.tsx`（テストとコメントを除く）を次の grep で数えた（2026-12-09、develop の 2391035）。

```bash
grep -rnE '<語>' src/app src/components --include='*.tsx' | grep -v __tests__ | grep -vE ':[0-9]+:\s*(//|\{/\*|\*)'
```

| 意味 | 今の表記 | そろえる表記 | 直す場所 | 直さない場所 |
|------|----------|--------------|----------|--------------|
| 買う物 | 「アイテム」 | 「商品」 | 15 か所（14 行。下の一覧） | サーバー・domain・同期のエラー文（画面に出さない） |
| 買う物 | 「買いたいもの」 | 画面の名前としてだけ残す | 0 か所 | 9 か所（ホームの見出し 2・空のとき 2・「買いたいものから」タブ・「「買いたいもの」に戻ります」・「買いたいものの一覧に戻ります」・グループの説明・プライバシーポリシー） |
| 買う物 | 「新規追加アイテム」 | 「新しく追加する商品」 | 上の 15 か所に含む | — |
| リストから取り除く | 「外す」 | 「外す」 | `ItemSelector` の新しい商品のボタン 1 か所（`aria-label="削除"` → 「「<名前>」を外す」） | リストの詳細の「外す」（もうそろっている） |
| データを消す | 「消す」 | 「削除」 | 5 か所（リストの削除と、チェック 0 件の完了のダイアログの選択肢 4・説明 1） | 「削除」の表記（61 か所。もうそろっている） |
| 買い物を終える | 「買い物を完了」「完了」 | 「購入完了」 | 2 か所（リストの詳細の失敗の見出し・履歴が空のときの説明） | 「同期が完了しました」「確認を完了してから」（別の意味） |
| チェックした数 | 「M/N 完了」「進捗」 | 「カゴに入れた」 | 2 か所（リストの一覧・リストの詳細の見出し） | — |
| 数量 | 「x2」 | 「×2」（U+00D7） | 7 か所（ホーム 2・リストの詳細 2・履歴 1・`ItemSelector` 2） | — |

「アイテム」の 15 か所:

- `src/app/page.tsx`: 「リストに追加済みのアイテムも表示」「該当するアイテムがありません」、追加のボタンの `aria-label`、シートの見出し「アイテムを編集」「アイテムを追加」
- `src/app/lists/detail/page.tsx`: 「アイテムがありません」、追加のボタンの `aria-label`、シートの見出し
- `src/app/history/page.tsx`: 削除の確認「履歴に含まれるアイテムも…」
- `src/app/tags/page.tsx`: 「N件のアイテムに紐付いています」
- `src/components/features/sync/DataMergeStatus.tsx`: 「アイテム: N件」
- `src/components/features/items/ItemForm.tsx`: ラベル「アイテム名」
- `src/components/features/items/ItemSelector.tsx`: 「該当するアイテムがありません」、ラベル「アイテム名」、「新規追加アイテム (N件)」

テストが探している文言も一緒に直す（E2E: `item-management`・`shopping`・`list-creation`・`multi-select` の各 spec。単体: `src/app/**/__tests__`・`src/components/features/items/__tests__`・`src/components/ui/__tests__`）。

## テスト

- a11y の振る舞いは単体テストで確かめる。フォーカスのリングは jsdom で `:focus-visible` を計算できないので、箱に `peer-focus-visible:ring-2` などのクラスが付き、入力が `peer` で箱より前の兄弟であることを確かめる。ラベルの結び付きは `for` と `id` の一致と `getByLabelText` で確かめる
- 用語と数量は、各画面の単体テストと E2E で文言を探す

## 決めたこと（Issue に書かれていないこと）

1. 「買いたいもの」は消さず、ホームの画面の名前（と、その画面を指す文言）としてだけ使う。物は「商品」と呼ぶ。下のナビやホームの見出しを変えると、画面の名前が変わってしまうため
2. 「外す」はリストから取り除く操作（カタログの商品は残る、またはまだ保存していない新しい商品）、「削除」はデータを消す操作に使い分ける。「消す」は画面に出さない
3. 1. のため、チェック 0 件の完了（2026-11-17 のユーザーの決定）とメニューからのリストの削除（2026-11-18）のダイアログの選択肢を「リストだけ削除して商品は元に戻す」「リストの商品ごと削除」に変える。意味は変えない
4. `ItemSelector` の新しい商品のボタンは、保存前の商品をリストに入れる候補から取り除くだけなので「外す」とし、名前を「「<名前>」を外す」にする（リストの詳細の「「<名前>」をリストから外す」にそろえ、どの商品のボタンか分かるようにする）。今の spec の「新しい商品の送信中の操作」も「外す」と書いている
5. 「新規追加アイテム」は「新しく追加する商品」にする
6. 「完了」は購入完了だけに使う。チェックした数は「カゴに入れた」と呼び、リストの一覧は「カゴに入れた M/N」、リストの詳細の見出しは「カゴに入れた」にする
7. 進み具合のバーは `role="progressbar"` にし、`aria-valuetext` を「N 件中 M 件」にする
8. フォーカスのリングの色は、アプリのほかの入力のフォーカスと同じ `blue-500` にする（テーマの色は使わない。テーマによってはチェック済みの箱の色と同じになり、リングが見えないため）
9. 数量の表し方は `withQuantity`・`formatQuantity` にまとめる。`×` の前の空白は今の「x」と同じく、名前の後ろに 1 つ入れる
10. サーバー・domain・同期のエラー文の「アイテム」は直さない（画面に出さないため）。タグのチップの選択の状態（色だけ）は、Issue の範囲の外なので別の Issue にする
