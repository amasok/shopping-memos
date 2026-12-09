# Tasks

承認（APPROVED）の後に始める。各タスクは RED → GREEN → REFACTOR の順。かっこ内は、そのタスクでテストを書く specs の Scenario。

## 1. 1 件ずつ順にリストへ足す処理

- [x] 1.1 `src/lib/__tests__/submitInOrder.test.ts` を先に書き、ID を順に送って失敗で止め、済んだ ID と失敗を返す `src/lib/submitInOrder.ts` を足す（hooks からも components からも使うので `src/lib` に置く）
- [x] 1.2 `src/app/lists/detail/page.tsx` の「商品を追加」の既存の商品の追加を `submitInOrder` に替える（振る舞いは変えない。今のリストの詳細のユニットテストと E2E が通ること）

## 2. フックと選ぶ状態

- [x] 2.1 `src/hooks/data/__tests__/useBulkItemActions.test.tsx` に先に書く（shopping「選んだ商品を選んだリストに追加する」「リストへの追加が途中で失敗すると残りを選んだままシートを開いておく」のフックの側、catalog「処理中はリストに追加を二度押しても 1 回だけ足す」のフックの側。サーバーと端末の DB の両方）
- [x] 2.2 ローカルファーストのキューのテストを足す（shopping「ローカルファーストではリストへの追加をキューに積む」）
- [x] 2.3 `useBulkItemActions.ts` に `addToList(listId, itemIds)` を足す（`useListMutations` の `addItemToList` を使う。ほかの一括の操作と同時に 1 つだけ）
- [x] 2.4 `useItemSelection.ts` に、指定した ID を選んだ状態から外す `remove` を足す（テストを先に）

## 3. 画面

- [x] 3.1 `src/components/features/items/__tests__/` に `SelectionActionBar`（「リストに追加」のボタン）と `AddToListSheet`（リストの名前と件数を渡された順に出す、処理中はボタンを押せない）のテストを先に書く
- [x] 3.2 `AddToListSheet.tsx` を書き、`SelectionActionBar.tsx` にボタンを足す
- [x] 3.3 `src/app/__tests__/page.test.tsx` に先に書く（catalog「進行中のリストがあればリストに追加の操作を出す」「進行中のリストがなければリストに追加の操作を出さない」、shopping「選んだ商品を選んだリストに追加する」「1 件だけ選んでもリストに追加できる」「追加先のシートには表示中のスコープの進行中のリストだけを出す」「グループを表示しているときはそのグループの進行中のリストだけを出す」（テストのデータに個人の進行中・個人の完了・グループの進行中と完了・ほかのグループのリストを混ぜる）「追加先を選ばずにシートを閉じると何も変えない」「追加先のシートが開いているときの Esc はシートを閉じるだけ」「処理中は追加先のシートを閉じられない」「最初の商品で失敗したら選んだ商品はそのまま残る」「リストへの追加が途中で失敗すると残りを選んだままシートを開いておく」「押し直すと残りの商品だけを追加する」「オフラインでリストへの追加に失敗したらオフラインの文言を出す」）
- [x] 3.4 `src/app/page.tsx` で、表示中のスコープの進行中のリストをシートに渡し、`addToList` と選ぶ状態をつなぐ

## 4. E2E

- [x] 4.1 `e2e/multi-select.spec.ts`（ゲスト）に、選んだ商品を既存のリストに足すと一覧から消えてリストに出ることを足す（shopping「ゲストは端末の DB のリストに追加する」「リストに追加した商品は買いたいものの一覧から消える」）

## 5. 確認

- [x] 5.1 `npm run lint`・`npm run typecheck`・`npm run spec:validate`
- [x] 5.2 `npm run test:run`・`npm run build`
- [x] 5.3 `npm run test:e2e:local`（リストの詳細の追加を含む全部）
