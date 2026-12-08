# Tasks

各タスクは RED → GREEN → REFACTOR の順。かっこ内は、そのタスクでテストを書く specs の Scenario。

## 1. トーストと文言

- [x] 1.1 `src/lib/__tests__/failureMessage.test.ts` を先に書き、`src/lib/failureMessage.ts` を作る（「オンラインで失敗したときの文言」「オフラインで失敗したときの文言」）
- [x] 1.2 `src/contexts/__tests__/ToastContext.test.tsx` を先に書き、`src/components/ui/Toast.tsx` と `src/contexts/ToastContext.tsx` を作る（「失敗の知らせは role="alert" で出る」「失敗でない知らせは role="status" で出る」「新しい知らせは前の知らせを置き換える」「知らせは 5 秒で消える」「閉じるのボタンで知らせが消える」「操作のボタンを押すとその操作が 1 回だけ走り知らせが消える」「操作を渡さない知らせにはボタンが閉じるだけ」）
- [x] 1.3 `src/app/providers.tsx` に `ToastProvider` を入れる

## 2. 商品・リスト

- [x] 2.1 `src/components/features/items/__tests__/ItemForm.failure.test.tsx` に失敗のテストを先に書き、`ItemForm.tsx` の `handleSubmit`・`handleDelete` から知らせを出す（「商品の追加に失敗するとシートは開いたままで入力が残る」「続けて追加するときに失敗すると入力が消えない」「商品の更新に失敗するとシートは開いたまま」「商品の削除に失敗するとシートは開いたまま」「エラーの中身は画面に出さない」「商品のシートでのタグの作成に失敗すると入力欄が残る」）
- [x] 2.2 `src/components/features/items/__tests__/ItemSelector.failure.test.tsx` に失敗のテストを先に書き、`ItemSelector.tsx` に失敗の句の props を足して知らせを出し、`/lists/new` とリストの詳細から句を渡す（「リストの作成に失敗すると選んだ商品が残る」「リストへの追加に失敗すると選んだ商品が残る」「リストへの追加が途中で失敗すると追加できた商品は選択から外れる」。途中まで済んだ分は `PartialSubmitError` で返す）
- [x] 2.3 `src/app/lists/detail/__tests__/page.test.tsx` に失敗のテストを先に書き、`handleToggle` に `try/catch` を足して知らせを出す（「チェックの切り替えに失敗するとチェックは元のまま」）

## 3. タグ・履歴

- [x] 3.1 `src/app/tags/__tests__/page.failure.test.tsx` に失敗のテストを先に書き、`handleAddTag`・`handleDeleteTag` に `try/catch` を足し、名前の変更とあわせて知らせを出す（「タグの作成に失敗すると入力欄が残る」「タグの名前の変更に失敗するとシートは開いたまま」「タグの削除に失敗すると確認は開いたまま」）
- [x] 3.2 `src/app/history/__tests__/page.test.tsx` に失敗のテストを先に書き、リストに戻す・削除から知らせを出す（「履歴をリストに戻すのに失敗すると履歴の画面に残る」「履歴の削除に失敗すると確認は開いたまま」）

## 4. グループ

- [x] 4.1 `src/app/groups/__tests__/page.test.tsx` に失敗のテストを先に書き、作成から知らせを出す（「グループの作成に失敗するとシートは開いたまま」「グループへの参加の失敗はシートの中に出す」）
- [x] 4.2 `src/app/groups/[id]/__tests__/page.test.tsx` に失敗のテストを先に書き、名前の変更・招待コードの再発行・招待の受け付けの切り替え・メンバーの削除・退出・削除から知らせを出す（「グループの名前の変更に失敗すると編集のまま」「招待コードの再発行に失敗すると知らせが出る」「招待の受け付けの切り替えに失敗すると知らせが出る」「メンバーの削除に失敗すると確認は開いたまま」「退出に失敗するとグループの詳細に残る」「グループの削除に失敗するとグループの詳細に残る」）

## 5. E2E

- [x] 5.1 `e2e/auth/` に、tRPC の商品の作成を `page.route` で失敗させ、トーストが出てシートと入力が残ることを確かめるテストを足す（「商品の追加に失敗するとシートは開いたままで入力が残る」の E2E）

## 6. 確認

- [ ] 6.1 `npm run lint`・`npm run typecheck`・`npm run test:run`・`npm run build` が通る
- [ ] 6.2 `npm run test:e2e:local` を全部流し、プロジェクトごとの件数を報告に書く
