# Tasks

承認（APPROVED）の後に始める。各タスクは RED → GREEN → REFACTOR の順。かっこ内は、そのタスクでテストを書く specs の Scenario。

## 1. Checkbox

- [ ] 1.1 `src/components/ui/__tests__/Checkbox.test.tsx` を先に書く（「キーボードでフォーカスすると見た目の箱にリングが出る」「チェックしていてもしていなくてもリングが付く」「id を渡さなくてもラベルから入力が見つかる」「同じ画面の 2 つのチェックボックスは id が重ならない」「id を渡すとその id を使う」）
- [ ] 1.2 `src/components/ui/Checkbox.tsx` に `peer-focus-visible` のリングと `useId` を入れる

## 2. 数量の表し方

- [ ] 2.1 `src/lib/__tests__/format.test.ts` を先に書く（`formatQuantity`・`withQuantity`。数量 1 は名前だけ、2 以上は `×`）
- [ ] 2.2 `src/lib/format.ts` を作り、`src/app/page.tsx`・`src/app/lists/detail/page.tsx`・`src/app/history/page.tsx`・`ItemSelector.tsx` の 7 か所を置き換える（「リストの詳細では数量を×で出す」「買いたいものの一覧と商品を選ぶ画面と履歴でも数量を×で出す」の単体テストを各画面の `__tests__` に足す）

## 3. 商品のフォームの id

- [ ] 3.1 `src/components/features/items/__tests__/itemFormIds.test.tsx` を先に書く（「商品のフォームと商品を選ぶ画面を同時に出しても id が重ならない」）
- [ ] 3.2 `ItemForm.tsx`・`ItemSelector.tsx` の名前とメモの id を `useId` にする

## 4. 進み具合

- [ ] 4.1 `src/app/lists/detail/__tests__/` と `src/app/lists/__tests__/` に先に書く（「リストの詳細の進み具合はカゴに入れた件数を progressbar で伝える」「買い物リストの一覧ではカゴに入れた件数を文字で出す」「リストの詳細の商品のチェックボックスは商品名で見つかる」）
- [ ] 4.2 `src/app/lists/detail/page.tsx` のバーに `role="progressbar"` と `aria-*` を付けて見出しを「カゴに入れた」にし、`src/app/lists/page.tsx` の「M/N 完了」を「カゴに入れた M/N」にする

## 5. 用語

- [ ] 5.1 今の単体テストのうち古い文言を探しているものを新しい文言に直し、足りない Scenario のテストを足す（「商品の追加と編集のシートは商品と呼ぶ」「リストの詳細の追加のボタンとシートは商品と呼ぶ」「一覧が空や絞り込みで 0 件のときは商品と呼ぶ」「新しく追加する商品の見出しと外すボタン」「購入完了に失敗したときの見出しは購入完了と呼ぶ」「履歴が空のときの説明は購入完了と呼ぶ」「タグの件数と履歴の削除の確認は商品と呼ぶ」「ログインのときの取り込みの件数は商品と呼ぶ」、`shopping` の MODIFIED の各 Scenario の文言）
- [ ] 5.2 design.md の用語の表のとおり、各画面の文言を直す

## 6. E2E

- [ ] 6.1 `e2e/` の古い文言を直す（`item-management.spec.ts` の「アイテムを追加」「アイテムを編集」「x3」、`multi-select.spec.ts` の「x3」、`shopping.spec.ts` のダイアログの選択肢、`list-creation.spec.ts` の「完了」と新しい商品の「削除」のボタン）。リストの詳細で、チェックボックスにキーボードでフォーカスするとリングが見えること（`box-shadow` が付く）を 1 つ足す

## 7. 確認

- [ ] 7.1 `npm run lint`・`npm run typecheck`・`npm run build`・`npm run test:coverage`（lines・statements 85%、functions 81%）・`npm run spec:validate`
- [ ] 7.2 `npm run test:e2e:local` を全部流す
