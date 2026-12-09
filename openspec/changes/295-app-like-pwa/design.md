# Design: PWA で開いたときの見た目と操作を、ネイティブのアプリに近づける

## 置き場所

画面の外枠（`src/app/` のレイアウト・メタデータ・CSS、`src/components/layouts/`、`src/components/ui/`）と `ThemeContext` だけを変える。境界づけられたコンテキスト（catalog・shopping・identity・sync）の domain・application・infrastructure には触らない。DB の変更はない。

| 変えるもの | ファイル |
|---|---|
| ステータスバー・viewport・最初のテーマの色 | `src/app/layout.tsx`（`metadata.appleWebApp.statusBarStyle`、`viewport.viewportFit`・`themeColor`） |
| manifest の色 | `src/app/manifest.ts` |
| `--theme-bar`、タッチの抑止、フェードイン | `src/app/globals.css` |
| ヘッダーの 2 つの形・色・safe-area・押したときの反応 | `src/components/layouts/Header.tsx` |
| 下の safe-area・押したときの反応 | `src/components/layouts/BottomNav.tsx`、`src/components/layouts/AppLayout.tsx`（`mainPaddingClass`・`min-h-dvh`・フェードイン） |
| リストの詳細のヘッダー | `src/app/lists/detail/page.tsx`（独自の `header` の className だけ） |
| FAB の位置 | `src/app/page.tsx`（`fab-add-item` の `bottom-20`。#293 の取り込みのあとに変える） |
| 選ぶモードのバーの位置 | `src/components/features/items/SelectionActionBar.tsx`（`bottom-16`） |
| ボトムシートの中身 | `src/components/ui/BottomSheet.tsx`（中身の要素） |
| ブラウザのテーマの色の追従 | `src/contexts/ThemeContext.tsx` |
| 選べる本文 | `src/app/terms/page.tsx`・`src/app/privacy/page.tsx`・`src/app/groups/[id]/page.tsx`（招待コード） |
| ヘッダーのない画面 | `src/app/login/page.tsx`・`src/components/auth/OnboardingView.tsx`・`src/app/~offline/page.tsx` |
| 読み込み中 | `src/components/ui/LoadingSpinner.tsx` の `LoadingPage`（段階 2） |

## ステータスバー

- `black-translucent` にすると、iOS はステータスバーを透明にして時刻・電池の文字を白で描き、画面はステータスバーの裏から始まる。`default` のままだと、ステータスバーは白い帯で別に出る（今の問題）
- 白い文字が読めるよう、ステータスバーの裏にくるヘッダーは濃い色にする。テーマの `--theme-primary` はオレンジ（`#f97316`）で白との比が約 2.8 と低いので、各テーマの `--theme-primary-hover` と同じ色を `--theme-bar` として新しく置く（オレンジ `#ea580c` 約 3.6、テラコッタ `#b45309`、コーラル `#e11d48`、ブルー `#2563eb`。どれも 3:1 以上で、太字 18px 以上の見出しの基準を満たす）
- ヘッダーのない画面（ログインなど）は、ステータスバーの裏が明るい背景のままなので、白い文字が読みにくい。その画面では上の safe-area を空けるだけにし、実機で確かめる（proposal の「実機で確かめること」）。読みにくければ、その画面の上の safe-area の帯だけ `--theme-bar` で塗る案に切り替える

## Header

- 形は `showBackButton` で分ける（新しい prop は足さない）。タブの画面は左寄せの `text-xl`、下の画面は 3 つの列（左 44px・中央の見出し・右 44px 以上）にして見出しを中央に置く。見出しは `truncate`
- 高さは `h-14` の中身に、`pt-[env(safe-area-inset-top)]` を外側の `header` に足す
- 「戻る」は 44×44px（`h-11 w-11`）、`active:bg-white/20`、`focus-visible:ring-2 focus-visible:ring-white`
- `rightAction` に渡すボタンは白い文字で描かれる前提にする（今は使っている画面がない）
- リストの詳細の独自のヘッダーは、`Header` に寄せず className だけをそろえる（名前の編集の入力・メニューを持つため）。名前の入力は白い背景のまま、ボタンの文字とアイコンは白にする

## テーマの色の追従

- 最初の表示は `viewport.themeColor = "#ea580c"`（既定のオレンジ）。Next が `<meta name="theme-color">` を出す
- `ThemeContext` の `data-theme` を付ける effect で、同じ `<meta name="theme-color">` の `content` を、テーマごとの色の表（`THEMES` に `barColor` を足す）で書き換える。meta がなければ作る
- CSS 変数を `getComputedStyle` で読まず表で持つのは、jsdom でも確かめられ、描画の前でも値が決まるため。`globals.css` の `--theme-bar` と表の値がずれないよう、テストで両方を突き合わせる
- manifest は利用者ごとに変えられないので、既定のテーマの色にする。起動の画面（スプラッシュ）の背景はオレンジの `--theme-surface`（`#fef7ee`）。ほかのテーマの人には、起動のときに一瞬オレンジ系の背景が見える（白よりは目立たない）

## タッチの抑止

```css
html, body { overscroll-behavior: none; }
html { -webkit-tap-highlight-color: transparent; touch-action: manipulation; }
body { -webkit-touch-callout: none; user-select: none; -webkit-user-select: none; }
input, textarea, [contenteditable], .select-text, .select-text * {
  -webkit-touch-callout: default; user-select: text; -webkit-user-select: text;
}
img { -webkit-user-drag: none; }
```

- `select-text` は Tailwind のユーティリティと同じ名前で、`user-select: text` の上に `-webkit-touch-callout: default` と子孫への指定を足す
- 選べる本文は、長い文を引用したい利用規約・プライバシーポリシーと、手で写したい招待コードにした。商品名・メモは、ホームの長押しが選ぶモードに使われているので選べないままにする
- `overscroll-behavior: none` で Android の引っ張っての再読み込みも止まる。アプリにその代わりの操作はないが、データはフォーカスで取り直す（TanStack Query）ので困らないと判断した

## safe-area の数値

- 下のナビ: 中身 56px + 上の線。`nav` に `pb-[env(safe-area-inset-bottom)]`
- `AppLayout` の下のナビありの余白: `pb-[calc(4rem+env(safe-area-inset-bottom))]`、FAB ありは `pb-[calc(9rem+env(safe-area-inset-bottom))]`（今の `pb-16`・`pb-36` に safe-area を足したもの）。下のナビなしの分（`hasBottomBar` など）は今のまま
- FAB: `bottom-[calc(5rem+env(safe-area-inset-bottom))]`（今の `bottom-20`）
- 選ぶモードのバー: `bottom-[calc(4rem+env(safe-area-inset-bottom))]`（今の `bottom-16`）
- ボトムシートの中身: `pb-[calc(1rem+env(safe-area-inset-bottom))]`（今の `p-4` の下）、`overscroll-contain`

## 段階 2

- `LoadingPage` は、灰色の角丸の帯を 3 本（カードの形）並べる。色は `bg-gray-200`、点滅は `animate-pulse motion-reduce:animate-none`
- フェードインは `globals.css` に `@keyframes app-fade-in`（opacity 0→1、150ms）と `.animate-app-fade-in` を置き、`@media (prefers-reduced-motion: reduce)` で `animation: none`。`AppLayout` の `main` に付ける。読み込み中から中身に変わるときは、どのページも同じ位置の `AppLayout` のまま描き直されるので、`main` は作り直されず、2 回目のフェードインは起きない
- 横スライドの切り替え（View Transitions）は Non-goals。Next の実験的な機能に頼るため

## テスト

- Vitest（jsdom）で、className・属性・`metadata`/`viewport`/`manifest()` の値・`globals.css` の中身（`fs` で読む）・`<meta name="theme-color">` を確かめる。safe-area の実際の効き方は jsdom では測れないので、実機で確かめる
- 既存の `Header`・`BottomNav`・`AppLayout` のテスト（`src/components/layouts/__tests__/`）の className の期待を、新しい値に合わせる
- E2E は、ヘッダーの見出し・戻るの名前を変えないので、今のテストが通ることを確かめる（Mobile Chrome を含む）

## 決めたこと（Issue に書かれていないこと）

ユーザーの要望（2026-12-09）をもとに、実装担当が決めた。ユーザーの確認を待つ。

1. ヘッダーはなくさず、テーマの色の帯にしてステータスバーとつなげる（白い帯 2 本に見えるのをやめる）。iOS の「大きな見出しがスクロールで縮む」形は、作りが大きいので見送る
2. ヘッダーの色は、テーマのメインの色より少し濃い色（`--theme-bar`）にする（白い文字を読めるようにするため）
3. タブの画面は見出しを左に大きく、下の画面は戻るボタンと中央の見出しにする
4. 文字を選べるのは、入力欄・利用規約とプライバシーポリシーの本文・招待コードだけにする
5. 読み込み中はスケルトン、画面を開いたときは短いフェードインまで。横スライドの切り替えはしない
6. 段階 1（外枠とタッチ）と段階 2（読み込みとフェードイン）に分けて実装する
