# Tasks

1 つの PR で出す。各タスクは RED → GREEN → REFACTOR の順。かっこ内は、そのタスクでテストを書く Requirement（Scenario ごとに 1 つ以上）。

## 1. まとめて追加（貼り付け）

- [x] 1.1 `src/shared/schemas/limits.ts` に上限、`src/modules/shopping/domain/services/pastedItems.ts` に行に分ける関数（文を商品の行に分ける・行の文字を整える・追加できない行）
- [x] 1.2 `src/infrastructure/local/shoppingRepository.ts` の `addNamesToList` と `src/hooks/data/useListMutations.ts`（選んだ行をまとめてリストに入れる。ゲスト・個人の暗号化・グループの暗号化）
- [x] 1.3 `src/app/lists/paste/page.tsx` と部品（追加先を選ぶ、リストが 0 件で鍵が閉じているとき、取り込み中、ログインと鍵の状態ごとのまとめて追加、二重押し、失敗で行が残る、行は文字としてだけ出す）
- [x] 1.4 `src/app/lists/page.tsx` の入口、`src/lib/sw/config.ts` のプリキャッシュ（まとめて追加の画面を開く）

## 2. 共有で受け取る

- [x] 2.1 `src/lib/sw/shareInbox.ts` と `src/app/sw.ts`（共有した文を端末の中で受け取る、受け取った文を画面に 1 回だけ渡す）
- [x] 2.2 `src/lib/routes.ts` の `from` と、画面で受け取る処理。React の StrictMode で 2 回動いても、1 回だけ尋ねる
- [x] 2.3 `src/app/share/route.ts`（サーバーに届いた共有は読まずに画面へ移す。本文を読むと失敗する `Request` で試す）
- [x] 2.4 `src/app/manifest.ts`（共有の送り先としての登録。2 つの環境変数のどちらでも `share_target` を出さない。判定は `src/lib/sw/kill-switch.ts` に出し、`src/app/serwist/[path]/route.ts` と共用する）
- [x] 2.5 `src/app/privacy/page.tsx` の 1 段落

## 3. 確認

- [x] 3.1 E2E: `e2e/bulk-add.spec.ts`（貼り付け → 外す → 追加、URL の行で通信が出ない）、`e2e/offline/share-in.spec.ts`（ページから `/share` へのフォームの POST で共有を再現し、オフラインで並ぶ・URL と保存場所に文が残らない）
- [x] 3.2 lint・typecheck・build・関係するテストと、3.1 の E2E（全体の test:run と E2E は PR の CI）
- [x] 3.3 `docs/design-doc.md` と `AGENTS.md` の画面の一覧に `lists/paste` と `share` を足す
- [x] 3.4 リリースの前に人が確かめることを PR に書く: Preview を Android の Chrome でホーム画面に追加し、ほかのアプリから複数行の文を共有する。iPhone で貼り付ける
