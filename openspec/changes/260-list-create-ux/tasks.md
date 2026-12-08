# Tasks

承認（APPROVED）の後に始める。各タスクは RED → GREEN → REFACTOR の順。かっこ内は、そのタスクでテストを書く specs の Scenario。

## 1. 入力中の商品の自動確定とボタンの文言

- [ ] 1.1 `src/components/features/items/__tests__/ItemSelector.autocommit.test.tsx` を先に書く（「名前を入れたまま作成すると入力した商品がリストに入る」「入力した数量・メモ・タグも一緒に確定する」「確定済みの新しい商品と入力中の商品を両方送る」「買いたいもののタブを見ていても入力中の商品を確定する」「名前が空白だけなら入力中の商品として送らない」「自動で確定した商品は送信に失敗しても新規追加アイテムに残る」「名前を入れるとボタンの件数に数える」「何も選ばず何も入力していないリストへの追加のボタンは理由を出して押せない」「名前が空白だけなら件数に数えない」、`emptySubmitLabel` を渡したときに 0 件で押せて空で送ること）
- [ ] 1.2 `ItemSelector.tsx` の `handleSubmit`・件数・文言を直し、`emptySubmitLabel` を足す

## 2. 送信中の操作と途中の失敗

- [ ] 2.1 `src/components/features/items/__tests__/ItemSelector.submitting.test.tsx` を先に書く（「送信中は新しい商品を外せない」「途中で失敗するとまだ送っていない新しい商品は残る」「送信中に足した新しい商品は途中の失敗で消えない」）
- [ ] 2.2 `ItemSelector.tsx` の新しい商品に `key` を持たせ、送信中の「外す」を止め、途中の失敗を `key` で照らし合わせる

## 3. 一覧とボタンの大きさ

- [ ] 3.1 `src/components/features/items/__tests__/ItemSelector.layout.test.tsx` を先に書く（「一覧は中で高さを固定しない」、送信のボタンの行が sticky であること、「数量の ± と絞り込みのチップは 44px 以上」のクラスの側）
- [ ] 3.2 `ItemSelector.tsx` の一覧・送信のボタンの行・± ・チップ・「外す」のクラスを直す

## 4. リストの作成画面

- [ ] 4.1 `src/app/lists/new/__tests__/` に先に書く（「itemIds は重なりを除いた先頭の 500 件だけを使う」「何も選ばずに空のリストを作る」の画面の側。今の「リストの作成画面の初めの選択」のテストが通ったままであること）
- [ ] 4.2 `src/app/lists/new/page.tsx` で `itemIds` を 500 件で切り、`emptySubmitLabel` を渡す

## 5. E2E

- [ ] 5.1 `e2e/list-creation.spec.ts` に足す（「名前を入れたまま作成すると入力した商品がリストに入る」「何も選ばずに空のリストを作る」「一覧が長くても作成のボタンが画面の中に見えている」「数量の ± と絞り込みのチップは 44px 以上」）。リストの詳細のシートは「リストへの追加のシートでも入力中の商品を確定する」を足す

## 6. 確認

- [ ] 6.1 `npm run lint`・`npm run typecheck`・`npm run build` が通る
- [ ] 6.2 `npm run test:coverage` が通る（lines・statements 85%、functions 81%）
- [ ] 6.3 `npm run test:e2e:local` を全部流して通る
