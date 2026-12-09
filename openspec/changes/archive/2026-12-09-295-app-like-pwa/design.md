# Design: PWA で開いたときの見た目と操作を、ネイティブのアプリに近づける

## 置き場所

画面の外枠（`src/app/` のレイアウト・メタデータ・CSS、`src/components/layouts/`、`src/components/ui/`）と `ThemeContext` だけを変える。境界づけられたコンテキスト（catalog・shopping・identity・sync）の domain・application・infrastructure には触らない。DB の変更はない。

| 変えるもの | ファイル |
|---|---|
| ステータスバー・viewport・ステータスバーの裏の帯 | `src/app/layout.tsx`（`metadata.appleWebApp.statusBarStyle`・`metadata.other`、`viewport.viewportFit`、`status-bar-backdrop` の要素） |
| manifest の色 | `src/app/manifest.ts` |
| `--theme-bar`・`--bottom-nav-h`、タッチの抑止、`.selectable`、フェードイン | `src/app/globals.css` |
| ヘッダーの 2 つの形・色・safe-area・押したときの反応 | `src/components/layouts/Header.tsx` |
| 下の safe-area・押したときの反応 | `src/components/layouts/BottomNav.tsx`、`src/components/layouts/AppLayout.tsx`（`mainPaddingClass`・`min-h-dvh`・フェードイン） |
| リストの詳細のヘッダー・商品がないときの FAB・メモ | `src/app/lists/detail/page.tsx`（独自の `header` の className、FAB の `bottom-6`、メモに `selectable`） |
| グループの詳細のヘッダー・招待コード | `src/app/groups/[id]/page.tsx`（独自の `header` の className、招待コードに `selectable`） |
| 下のナビの上の知らせと案内 | `src/components/features/sync/DataMergeStatus.tsx`・`src/components/auth/PasskeyPrompt.tsx`・`src/components/pwa/UpdateAvailableToast.tsx`・`src/components/features/auth/LoginPromotionBanner.tsx`（`bottom-*`） |
| 画面の上の DB の知らせ | `src/lib/db/provider.tsx`（`top-0`） |
| 購入履歴のメモ | `src/app/history/page.tsx`（メモに `selectable`） |
| FAB の位置 | `src/app/page.tsx`（`fab-add-item` の `bottom-20`。#293 の取り込みのあとに変える） |
| 選ぶモードのバーの位置 | `src/components/features/items/SelectionActionBar.tsx`（`bottom-16`） |
| ボトムシートの中身 | `src/components/ui/BottomSheet.tsx`（中身の要素） |
| ブラウザのテーマの色の meta | `src/contexts/ThemeContext.tsx` |
| 選べる本文 | `src/app/terms/page.tsx`・`src/app/privacy/page.tsx` |
| ヘッダーのない画面 | `src/app/login/page.tsx`・`src/components/auth/OnboardingView.tsx`・`src/app/~offline/page.tsx` |
| 読み込み中 | `src/components/ui/LoadingSpinner.tsx` の `LoadingPage`（段階 2） |

## ステータスバー

- `black-translucent` にすると、iOS はステータスバーを透明にして時刻・電池の文字を白で描き、画面はステータスバーの裏から始まる。`default` のままだと、ステータスバーは白い帯で別に出る（今の問題）
- 白い文字が読めるよう、ステータスバーの裏は濃い色にする。テーマの `--theme-primary` はオレンジ（`#f97316`）で白との比が約 2.8 と低いので、`--theme-bar` を新しく置く（オレンジ `#c2410c` 約 5.2、テラコッタ `#b45309` 約 5.0、コーラル `#e11d48` 約 4.7、ブルー `#2563eb` 約 5.2）。どれも 4.5:1 以上なので、下の画面の見出し（`text-lg` 太字）の大きさに関係なく基準を満たす。`:root` にもオレンジの値を置く（`data-theme` は `ThemeProvider` の effect で付くので、最初の描画では無い）
- ステータスバーの裏は、ルートのレイアウトの固定の帯（`status-bar-backdrop`、`fixed inset-x-0 top-0 z-[55] h-[env(safe-area-inset-top)] bg-[var(--theme-bar)]`、`pointer-events-none`）でいつも塗る。ヘッダーのない画面（ログイン・初回の表示名・オフライン）、Suspense の待ちの `LoadingPage`、ボトムシートの暗い幕の上でも時刻が読める。ヘッダーは帯の下に同じ色で続くので、つなぎ目は見えない。トースト（`z-[60]`、top は safe-area の下）は帯より前
- Next 16 の `appleWebApp.capable` は `mobile-web-app-capable` しか出さない（`next/dist/lib/metadata/generate/basic.js`）。iOS が `apple-mobile-web-app-status-bar-style` を確実に読むよう、`metadata.other` で `apple-mobile-web-app-capable: yes` を足す。それでも iOS がステータスバーを透かさなければ、実機の結果で考え直す（proposal の「実機で確かめること」）

## Header

- 形は `showBackButton` で分ける（新しい prop は足さない）。タブの画面は左寄せの `text-xl`、下の画面は `grid grid-cols-[1fr_auto_1fr]` の 3 つの列（左に戻る、中央に見出し、右に `rightAction` を右寄せ）にして、右の操作が広くても見出しを中央に置く。見出しは `truncate`（中央の列に最大幅を付ける）
- 高さは `h-14` の中身に、`pt-[env(safe-area-inset-top)]` を外側の `header` に足す
- 「戻る」は 44×44px（`h-11 w-11`）、`active:bg-white/20`、`focus-visible:ring-2 focus-visible:ring-white`
- `rightAction` に渡すボタンは白い文字で描かれる前提にする（今は使っている画面がない）
- リストの詳細とグループの詳細の独自のヘッダーは、`Header` に寄せず className だけをそろえる（名前の編集の入力・メニューを持つため）。名前の入力は白い背景のまま、ボタンの文字とアイコンは白にする

## テーマの色の追従

- `viewport.themeColor` は使わない。Next 16 は画面を移るたびに head の meta を作り直す（`next/dist/client/components/app-router.js` の head の remount）ので、effect で書き換えた値が既定に戻り、effect は依存が変わらず動き直さない
- 代わりに `ThemeProvider` が `<meta name="theme-color" content={barColor} />` を描く。React 19 は描いた `<meta>` を `<head>` に移し、`ThemeProvider` は画面を移っても作り直されないので、値が保たれる。サーバーで描くときは既定のテーマの色。色はテーマごとの表（`THEMES` に `barColor` を足す）から引く
- CSS 変数を `getComputedStyle` で読まず表で持つのは、jsdom でも確かめられ、描画の前でも値が決まるため。`globals.css` の `--theme-bar` と表の値がずれないよう、テストで両方を突き合わせる
- 画面を移ったあとも meta が 1 つで値が保たれることは、jsdom では確かめられないので E2E（chromium）で確かめる
- manifest は利用者ごとに変えられないので、既定のテーマの色にする。Android の起動の画面（スプラッシュ）の背景はオレンジの `--theme-surface`（`#fef7ee`）。iOS は manifest の `background_color` を使わないことがあるので、`html` の背景も `var(--theme-surface)` にする

## タッチの抑止

```css
html, body { overscroll-behavior: none; }
html { -webkit-tap-highlight-color: transparent; touch-action: manipulation; }
body { -webkit-touch-callout: none; user-select: none; -webkit-user-select: none; }
html { background: var(--theme-surface); }
input, textarea, [contenteditable], .selectable, .selectable * {
  -webkit-touch-callout: default; user-select: text; -webkit-user-select: text;
}
img { -webkit-user-drag: none; }
```

- `selectable` は Tailwind の `select-text` と紛れないよう別の名前にした（長押しのメニューと子孫への指定も含むため）
- 選べる本文は、長い文を引用したい利用規約・プライバシーポリシー、手で写したい招待コード、URL などを写したい商品のメモ（リストの詳細と購入履歴。どちらも長押しの操作はない）にした。ホームの一覧の商品は、長押しが選ぶモードに使われているので、メモも含めて選べないままにする（今の `select-none` のまま）
- `overscroll-behavior: none` で Android の引っ張っての再読み込みも止まる。アプリにその代わりの操作はないが、データはフォーカスで取り直す（TanStack Query）ので困らないと判断した

## safe-area の数値

- `:root` に `--bottom-nav-h: calc(4rem + env(safe-area-inset-bottom))`。今の部品は下のナビを 4rem（64px）とみなして置いているので、その 4rem に safe-area を足したもの
- 下のナビ: 中身 56px + 上の線。`nav` に `pb-[env(safe-area-inset-bottom)]`
- `AppLayout` の下のナビありの余白: `pb-[var(--bottom-nav-h)]`、FAB ありは `pb-[calc(var(--bottom-nav-h)+5rem)]`（今の `pb-16`・`pb-36` に safe-area を足したもの）。下のナビなしの分（`hasBottomBar` など）は今のまま
- 今 `bottom-20`（4rem + 1rem）の部品（ホームの FAB・`DataMergeStatus`・`PasskeyPrompt`・`UpdateAvailableToast`）: `bottom-[calc(var(--bottom-nav-h)+1rem)]`
- 今 `bottom-36` の `LoginPromotionBanner`: `bottom-[calc(var(--bottom-nav-h)+5rem)]`（FAB の上）
- 選ぶモードのバー: `bottom-[var(--bottom-nav-h)]`（今の `bottom-16`）
- リストの詳細の商品がないときの FAB: `bottom-[calc(1.5rem+env(safe-area-inset-bottom))]`（今の `bottom-6`）
- 画面の上の DB の知らせ: `top-[env(safe-area-inset-top)]`（今の `top-0`）
- ボトムシートの中身: `pb-[calc(1rem+env(safe-area-inset-bottom))]`（今の `p-4` の下）、`overscroll-contain`

## 段階 2

- `LoadingPage` は、灰色の角丸の帯を 3 本（カードの形）並べる。色は `bg-gray-200`、点滅は `animate-pulse motion-reduce:animate-none`
- フェードインは `globals.css` に `@keyframes app-fade-in`（opacity 0→1 だけ、150ms、fill-mode は none）と `.animate-app-fade-in` を置き、`@media (prefers-reduced-motion: reduce)` で `animation: none`。`AppLayout` の `main` に付ける。読み込み中から中身に変わるときは、どのページも同じ位置の `AppLayout` のまま描き直されるので、`main` は作り直されず、2 回目のフェードインは起きない
- `transform` を使うと、`main` の中の固定の部品（FAB・ボトムシート・選ぶモードのバー）が `main` を基準に置かれてしまう。fill-mode を `forwards`/`both` にすると、終わったあとも `opacity: 1` の指定が残る。どちらも使わない。150ms の間だけ `main` に重なりの文脈ができるが、その間にボトムシートが開くことはない
- 横スライドの切り替え（View Transitions）は Non-goals。Next の実験的な機能に頼るため

## テスト

- Vitest（jsdom）で、className・属性・`metadata`/`viewport`/`manifest()` の値・`globals.css` の中身（`fs` で読む）・`<meta name="theme-color">` を確かめる。safe-area の実際の効き方は jsdom では測れないので、実機で確かめる
- `Header` のテスト（`src/components/layouts/__tests__/Header.test.tsx`）は今は無いので新しく作る。既存の `BottomNav`・`AppLayout` のテストの className の期待は、新しい値に合わせる
- E2E は、ヘッダーの見出し・戻るの名前を変えないので、今のテストが通ることを確かめる（Mobile Chrome を含む）

## 決めたこと（Issue に書かれていないこと）

ユーザーの要望（2026-12-09）をもとに、実装担当が決めた。ユーザーの確認を待つ。

1. ヘッダーはなくさず、テーマの色の帯にしてステータスバーとつなげる（白い帯 2 本に見えるのをやめる）。ステータスバーの裏は、どの画面でもテーマの色で塗る。iOS の「大きな見出しがスクロールで縮む」形は、作りが大きいので見送る
2. ヘッダーの色は、テーマのメインの色より少し濃い色（`--theme-bar`）にする（白い文字を読めるようにするため）
3. タブの画面は見出しを左に大きく、下の画面は戻るボタンと中央の見出しにする
4. 文字を選べるのは、入力欄・利用規約とプライバシーポリシーの本文・招待コード・リストの詳細と購入履歴の商品のメモにする。ホームの一覧は長押しで選ぶモードに入るので、メモも選べないまま
5. 読み込み中はスケルトン、画面を開いたときは短いフェードインまで。横スライドの切り替えはしない
6. 段階 1（外枠とタッチ）と段階 2（読み込みとフェードイン）に分けて実装する
