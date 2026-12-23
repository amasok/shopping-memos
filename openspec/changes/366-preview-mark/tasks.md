# Tasks

各タスクは RED → GREEN → REFACTOR の順。かっこ内は、そのタスクでテストを書く Scenario。1 つの PR で出す。

- [ ] 1.1 `next.config.ts` の `env` で Preview かどうかをビルドのときに固定し、判定と名前・アイコンのパスを返す関数を `src/lib/appEnv.ts` に作る
- [ ] 1.2 Preview 用のアイコン（192・512・apple-touch-icon・タブ用）を `public/icons/preview/` に置き、`src/app/manifest.ts` と `src/app/layout.tsx` の metadata で使い分ける（「Preview ではアイコンと名前が変わる」「本番では何も変わらない」）。タブのアイコンは `src/app/favicon.ico` が優先されないことを、ビルドした HTML で確かめる
- [ ] 1.3 `src/components/layouts/PreviewBadge.tsx` を作り、`src/app/layout.tsx` に置く（「Preview では全画面に札が出る」「本番では何も変わらない」）
- [ ] 1.4 `npm run lint`・`npm run typecheck`・`npm run build` と、変えたファイルに関係する vitest を流す。`VERCEL_ENV=preview` のビルドを開き、上の余白のある端末の幅でも札が見出しやボタンの文字を隠さないことを画像で確かめる
