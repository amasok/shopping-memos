# Tasks

各タスクは、先にテストを書いて失敗を確かめ（RED）、実装で通す（GREEN）。`src/app/page.tsx` の変更（1.9）は #293 が develop に入ってから行う。

## 段階 1: 外枠とタッチ

### 1.1 ステータスバーと viewport
- [ ] 1.1.1 テスト: 「ステータスバーは透ける形で画面は端まで描く」「ステータスバーの裏にテーマの色の帯を置く」（`src/app/__tests__/`）
- [ ] 1.1.2 `src/app/layout.tsx` の `statusBarStyle`・`metadata.other`・`viewportFit` を変え、`status-bar-backdrop` を置く

### 1.2 テーマのヘッダーの色とタッチの抑止（CSS）
- [ ] 1.2.1 テスト: 「テーマごとのヘッダーの色は白い文字と 4.5:1 以上の比」「画面全体でハイライトとゴムのスクロールと拡大と選択を止める」「入力欄と選べるようにした本文は選択できる」（`globals.css` を読む）
- [ ] 1.2.2 `src/app/globals.css` に `--theme-bar`・`--bottom-nav-h`・タッチの抑止・`.selectable` を足す

### 1.3 Header
- [ ] 1.3.1 テスト: 「ヘッダーは上の safe-area の分だけ内側に余白を持つ」「ヘッダーはテーマの色で文字は白」「タブの画面のヘッダーは見出しが左で大きく戻るボタンがない」「下の画面のヘッダーは戻るボタンが左で見出しが中央」「下の画面で右の操作がなくても見出しの右に同じ幅の空きがある」「ヘッダーの戻るボタンは押すと反応する」（`src/components/layouts/__tests__/Header.test.tsx`）
- [ ] 1.3.2 `src/components/layouts/Header.tsx` を 2 つの形にする

### 1.4 リストの詳細とグループの詳細のヘッダー
- [ ] 1.4.1 テスト: 「リストの詳細のヘッダーも下の画面の形にそろう」「グループの詳細のヘッダーも下の画面の形にそろう」「リストの詳細の戻るとメニューは押すと反応する」「商品がないリストの詳細の追加のボタンはホームバーの上に置く」
- [ ] 1.4.2 `src/app/lists/detail/page.tsx`・`src/app/groups/[id]/page.tsx` の独自のヘッダーの className と、リストの詳細の FAB の位置を変える

### 1.5 ブラウザのテーマの色と manifest
- [ ] 1.5.1 テスト: 「最初の表示のテーマの色は既定のテーマの色」「テーマを切り替えるとブラウザのテーマの色も変わる」「保存してあったテーマを読み込むとブラウザのテーマの色も変わる」（`src/contexts/__tests__/`）、「manifest の色は既定のテーマに合う」。`THEMES` の色と `globals.css` の `--theme-bar` が同じことも確かめる
- [ ] 1.5.2 `src/contexts/ThemeContext.tsx` で `<meta name="theme-color">` を描く。`src/app/manifest.ts` の色を変える
- [ ] 1.5.3 E2E: 「テーマを変えたあと別の画面に移ってもブラウザのテーマの色はそのまま」（`e2e/settings.spec.ts`）

### 1.6 下のナビと AppLayout
- [ ] 1.6.1 テスト: 「下のナビは下の safe-area の分だけ余白を持つ」「下のナビのタブは押すと反応する」「下のナビのある画面の中身は下の safe-area の分も空ける」（既存の `BottomNav`・`AppLayout` のテストの期待も直す）
- [ ] 1.6.2 `src/components/layouts/BottomNav.tsx`・`AppLayout.tsx` を変える

### 1.7 ボトムシート・選ぶモードのバー・下のナビの上の知らせ
- [ ] 1.7.1 テスト: 「ボトムシートの中のスクロールは後ろに伝わらない」「ボトムシートの中身は下の safe-area の分だけ余白を持つ」「下のナビの上の知らせと案内は下のナビに重ならない」、「ホームの追加のボタンと選ぶモードのバーは下の safe-area の上に置く」のうち選ぶモードのバー
- [ ] 1.7.2 `src/components/ui/BottomSheet.tsx`・`src/components/features/items/SelectionActionBar.tsx`・`DataMergeStatus.tsx`・`PasskeyPrompt.tsx`・`UpdateAvailableToast.tsx`・`LoginPromotionBanner.tsx` を変える

### 1.8 ヘッダーのない画面・dvh・選べる本文
- [ ] 1.8.1 テスト: 「画面の高さは dvh で決める」「ヘッダーのない画面は上の safe-area の分だけ余白を持つ」「画面の上の DB の知らせはステータスバーの下に出る」「利用規約とプライバシーポリシーの本文は選べる」「招待コードは選べる」「リストの詳細と購入履歴の商品のメモは選べる」
- [ ] 1.8.2 `AppLayout`・`src/app/login/page.tsx`・`src/components/auth/OnboardingView.tsx`・`src/app/~offline/page.tsx`・`src/lib/db/provider.tsx`・`src/app/terms/page.tsx`・`src/app/privacy/page.tsx`・`src/app/groups/[id]/page.tsx`・`src/app/lists/detail/page.tsx`・`src/app/history/page.tsx` を変える

### 1.9 ホームの FAB（#293 のあと）
- [ ] 1.9.1 テスト: 「ホームの追加のボタンと選ぶモードのバーは下の safe-area の上に置く」のうち FAB
- [ ] 1.9.2 `src/app/page.tsx` の `fab-add-item` の位置を変える

### 1.10 確認
- [ ] 1.10.1 `npm run lint`・`npm run typecheck`・`npm run test:run`・`npm run build`・`npm run test:e2e:local` が通る

## 段階 2: 読み込みとフェードイン

### 2.1 読み込み中
- [ ] 2.1.1 テスト: 「読み込み中は読み込み中と伝わるスケルトンが出る」「視差効果を減らす設定では帯が点滅しない」
- [ ] 2.1.2 `src/components/ui/LoadingSpinner.tsx` の `LoadingPage` をスケルトンにする

### 2.2 フェードイン
- [ ] 2.2.1 テスト: 「画面の中身はフェードインする」「視差効果を減らす設定ではフェードインしない」
- [ ] 2.2.2 `src/app/globals.css` にアニメーションを足し、`AppLayout` の `main` に付ける

### 2.3 確認
- [ ] 2.3.1 `npm run lint`・`npm run typecheck`・`npm run test:run`・`npm run build`・`npm run test:e2e:local` が通る
