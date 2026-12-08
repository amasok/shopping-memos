# Tasks

承認（APPROVED）と #259（`useToast`）の develop への取り込みの後に始める。各タスクは RED → GREEN → REFACTOR の順。かっこ内は、そのタスクでテストを書く specs の Scenario。

## 0. 準備

- [ ] 0.1 `git fetch origin && git merge origin/develop` で #259 を取り込み、`useToast` の API を確かめる

## 1. 長押しの判定とヒント

- [ ] 1.1 `src/hooks/__tests__/useLongPress.test.tsx` を先に書く（catalog「500ms 押し続けると長押しになる」「マウスでも長押しできる」「マウスの主ボタン以外では長押しにならない」「押したまま指が動くと長押しを取り消す」「500ms より前に離すと長押しにならずタップになる」「長押しのあとに離しても click は起きない」）
- [ ] 1.2 `src/hooks/useLongPress.ts` を書く
- [ ] 1.3 `src/hooks/__tests__/useLongPressHint.test.ts` を先に書き、`src/hooks/useLongPressHint.ts` と `src/components/features/items/LongPressHint.tsx` を書く（「閉じたヒントは開き直しても出ない」の localStorage の側）

## 2. 一括の操作

- [ ] 2.0 `src/infrastructure/local/__tests__/` に「ゲストの商品の更新は渡さなかったメモを消さない」を先に書き、`catalogRepository.updateItem` のゲストの経路を、入力にキーがあるときだけ `memo`・`groupId` を書くように直す
- [ ] 2.1 `src/modules/catalog/domain/services/__tests__/tagMapping.test.ts` を先に書き、`tagMapping.ts` を書く（「移動先の同じ名前のタグにつけ替える」「移動先にないタグは移動先に作ってつける」の計算の側）
- [ ] 2.2 `src/hooks/data/__tests__/useBulkItemActions.test.tsx` を先に書く（「確認してから選んだ商品を削除する」「選んだ商品を別のグループに移す」「移動先の同じ名前のタグにつけ替える」「移動先にないタグは移動先に作ってつける」「移動先に作れなかった商品は元から消さない」「移動先にタグを作れなかったらそのタグを持つ商品は移さない」「選んだ商品にタグをまとめてつける」「もうついているタグは重ねずその商品は書かない」「タグを一括でつけても名前・数量・メモは変わらない」「タグが上限を超える商品には書かずに失敗と数える」「一部の商品の削除に失敗しても残りを消して件数を知らせる」「一部の商品のタグ付けに失敗したら件数を知らせる」「一部の商品の移動に失敗したら件数を知らせる」「移動先にできて元を消せなかったら別の文言で知らせる」「処理中は削除するを二度押しても 1 回だけ消す」のフックの側。サーバーと端末の DB の両方）
- [ ] 2.3 ローカルファーストのキューのテストを足す（「ローカルファーストでは選んだ商品の削除をそれぞれキューに積む」）
- [ ] 2.4 `src/hooks/data/useBulkItemActions.ts` を書き、`src/hooks/data/index.ts` から出す

## 3. 選ぶモードの画面

- [ ] 3.1 `src/components/features/items/__tests__/` に `SelectionActionBar`・`MoveGroupSheet`・`BulkTagSheet` のテストを先に書く（「移動先のシートに今のグループは出さない」「ゲストにはグループを移動の操作を出さない」「ローカルファーストではグループを移動の操作を出さない」「タグのシートで新しいタグを作ってつける」「同じ名前のタグがあれば新しく作らずにそれを選ぶ」「新しいタグを作れなかったらシートを開いたまま知らせる」）
- [ ] 3.2 `useItemSelection.ts` と 3 つの部品を書く
- [ ] 3.3 `src/app/__tests__/page.test.tsx` を先に書く（catalog の「商品を選ぶモード」の Scenario すべて（「シートが開いているときの Esc はシートを閉じるだけ」「絞り込みを戻しても外れた商品は選ばれていない」「グループを戻しても選ぶモードに戻らない」を含む）、「処理中は商品をタップしても編集のシートが開かない」、「初めて使うときに長押しのヒントを出す」「一度長押しするとヒントは出なくなる」「商品がないときはヒントを出さない」「削除の確認をキャンセルすると何も消さない」「すべて成功したら失敗のトーストは出さない」、shopping「選んだ商品を渡してリストの作成画面を開く」「グループの商品を選んだときはグループも渡す」）
- [ ] 3.4 `src/app/page.tsx` の今の onTouchStart・onTouchEnd・onTouchCancel を `useLongPress` に替え、選ぶモードをつなぐ

## 4. リストの作成画面の初めの選択

- [ ] 4.1 `src/app/lists/new/__tests__/page.test.tsx` と `ItemSelector` のテストを先に書く（shopping「itemIds で渡した商品が初めから選ばれている」「itemId で渡した商品が初めから選ばれている」「一覧にない ID は無視する」「渡した商品を入れたままリストを作る」「作成画面でグループを変えると前のグループの商品は選んだ状態から外れる」）
- [ ] 4.2 `ItemSelector.tsx` に `initialSelectedIds` と送るときの絞り込みを足し、`lists/new/page.tsx` で `itemIds`・`itemId` を読む

## 5. E2E

- [ ] 5.1 `e2e/multi-select.spec.ts`（ゲスト。chromium と Mobile Chrome。Playwright にタッチの長押しの操作は無いので、Mobile Chrome では `dispatchEvent` で `pointerType: "touch"` の `pointerdown` を送り、待ってから `pointerup` を送る）: マウス・タッチの長押しで選ぶモードに入る、長押しのあとに編集のシートが開かない、ヒント、削除（確認とキャンセル）、タグをつける、リストを作る（作成画面で選ばれている）、Esc で抜ける
- [ ] 5.2 `e2e/auth/multi-select-move.spec.ts`（ログイン中）: 個人の商品をグループに移す（タグのつけ替えも）、グループを変えると選ぶモードを抜ける

## 6. 確認

- [ ] 6.1 `npm run lint`・`npm run typecheck`・`npm run test:coverage`（lines・statements 85%、functions 81%）・`npm run build` が通る
- [ ] 6.2 `npm run test:e2e:local` を全部流し、プロジェクトごとの件数を記録する
