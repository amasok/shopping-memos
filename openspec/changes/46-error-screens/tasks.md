# Tasks

各タスクは RED → GREEN → REFACTOR の順。かっこ内は、そのタスクでテストを書く Scenario。

- [ ] 1.1 共通の部品 `src/components/layouts/ProblemScreen.tsx`（見出し・説明・操作）を作る。スタイルのファイルがなくても読める形にする
- [ ] 1.2 `src/app/error.tsx`（描画に失敗した画面から読み込み直せる / 描画に失敗した画面からホームに戻れる / ホームで失敗したら「ホームに戻る」を出さない / エラーの中身を画面に出さない）
- [ ] 1.3 `src/app/global-error.tsx`（レイアウトが失敗しても、読み込み直せる画面が出る）
- [ ] 1.4 `src/app/not-found.tsx` と E2E（ない URL からホームに戻れる）
- [ ] 1.5 型・lint・関係するテスト・レビュー。E2E と build は PR の CI で確かめる
