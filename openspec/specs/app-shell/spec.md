# app-shell Specification

## Purpose

ホーム画面に追加した PWA を、ネイティブのアプリに近い見た目と触り心地にする。ステータスバーとテーマの色、safe-area、ヘッダーと下のナビの形、タッチの抑止、読み込み中の表示、画面を開いたときのフェードインを決める（#295）。

## Requirements

### Requirement: ステータスバーとヘッダーの一体化

システムは、ホーム画面に追加して開いたとき、ステータスバーの裏まで画面を描き、ヘッダーの色がステータスバーの裏まで続くようにする SHALL。`metadata.appleWebApp.statusBarStyle` は `"black-translucent"`、`viewport.viewportFit` は `"cover"` にし、`metadata.other` で `apple-mobile-web-app-capable: yes` も出す。ヘッダーは上の safe-area（`env(safe-area-inset-top)`）の分を内側の上に足し、見出しと操作のボタンがステータスバーに重ならないようにする。ヘッダーの背景はテーマの CSS 変数 `--theme-bar`、文字とアイコンは白にする。拡大の禁止は今のまま。

#### Scenario: ステータスバーは透ける形で画面は端まで描く
- **WHEN** ルートのレイアウトの `metadata` と `viewport` を読む
- **THEN** `metadata.appleWebApp.statusBarStyle` は `"black-translucent"`、`metadata.other["apple-mobile-web-app-capable"]` は `"yes"`、`viewport.viewportFit` は `"cover"` で、`maximumScale` は 1、`userScalable` は false のまま

#### Scenario: ヘッダーは上の safe-area の分だけ内側に余白を持つ
- **WHEN** `Header` を出す
- **THEN** `header` 要素は上の内側の余白に `env(safe-area-inset-top)` を含み、画面の上に固定（`sticky`・`top-0`）されている

#### Scenario: ヘッダーはテーマの色で文字は白
- **WHEN** `Header` を出す
- **THEN** `header` 要素の背景は `var(--theme-bar)` で、見出しの文字は白、下線（`border-b`）は付いていない

### Requirement: ヘッダーの色

`--theme-bar` はテーマごとに、白い文字との明るさの比が 4.5:1 以上になる色にする SHALL（オレンジ `#c2410c`・テラコッタ `#b45309`・コーラル `#e11d48`・ブルー `#2563eb`）。`data-theme` が付く前の最初の表示でも色が出るよう、`:root` にも既定（オレンジ）の値を置く。

#### Scenario: テーマごとのヘッダーの色は白い文字と 4.5:1 以上の比
- **WHEN** `globals.css` の `:root` と 4 つのテーマ（orange・terracotta・coral・blue）の `--theme-bar` を読む
- **THEN** どれにも `--theme-bar` があり、どの色も白（`#ffffff`）との明るさの比が 4.5:1 以上ある

### Requirement: ステータスバーの裏の帯

ヘッダーのない画面・読み込み中・画面の上に固定した知らせでもステータスバーの白い文字が読めるよう、ルートのレイアウトに、画面の一番上に固定した高さ `env(safe-area-inset-top)`・背景 `var(--theme-bar)` の帯（`data-testid="status-bar-backdrop"`、`aria-hidden`）を 1 つ置く SHALL。帯はヘッダーより前面、トーストより背面（トーストは帯の下に出る）に置く。safe-area のない端末・ブラウザでは高さ 0 で見えない。

#### Scenario: ステータスバーの裏にテーマの色の帯を置く
- **WHEN** ルートのレイアウトを出す
- **THEN** `status-bar-backdrop` の要素があり、`fixed`・`top-0`・高さ `env(safe-area-inset-top)`・背景 `var(--theme-bar)`・`aria-hidden="true"` で、`z-index` はボトムシート・確認の幕（`z-50`）より大きくトースト（`z-[60]`）より小さい（`z-[55]`）

### Requirement: タブの画面と下の画面のヘッダー

`Header` は、タブの画面（ホーム「買いたいもの」・買い物リスト・購入履歴・設定）と、戻るボタンのある下の画面とで形を分ける SHALL。

- タブの画面（`showBackButton` なし）: 見出し（`h1`）は左に寄せ、`text-xl`・太字。戻るボタンは出さない
- 下の画面（`showBackButton` あり）: 左に「戻る」のボタン（44×44px 以上）、見出し（`h1`）は画面の中央、右に `rightAction` の場所。`rightAction` がないときも、見出しが中央にくるよう右に同じ幅の空きを置く。右の操作が広くても見出しが中央にくるよう、左・中央・右の 3 つの列（左右は同じ幅）で並べる。見出しが長いときは 1 行で省略（…）する
- 「戻る」は、`backHref` があればそこへ、なければ履歴を 1 つ戻る（今のまま）

#### Scenario: タブの画面のヘッダーは見出しが左で大きく戻るボタンがない
- **WHEN** `title="買いたいもの"` だけを渡して `Header` を出す
- **THEN** 名前「買いたいもの」の `h1` が `text-xl` で出て、名前「戻る」のボタンもリンクもない

#### Scenario: 下の画面のヘッダーは戻るボタンが左で見出しが中央
- **WHEN** `title="タグ管理"`・`showBackButton`・`backHref="/settings"` を渡して `Header` を出す
- **THEN** 名前「戻る」のリンクは `/settings` を指して 44×44px 以上の大きさで、`h1`「タグ管理」は中央寄せで 1 行に省略される

#### Scenario: 下の画面で右の操作がなくても見出しの右に同じ幅の空きがある
- **WHEN** `rightAction` を渡さずに `showBackButton` 付きの `Header` を出す
- **THEN** ヘッダーの中身は左右が同じ幅の 3 つの列（`grid-cols-[1fr_auto_1fr]`）で、見出しは中央の列にある

### Requirement: 詳細の画面の独自のヘッダー

リストの詳細の独自のヘッダー（名前の編集・メニュー）と、グループの詳細の独自のヘッダー（戻る・メニュー）も、下の画面と同じ色・高さ・上の safe-area・戻るボタンの大きさにそろえ、下線（`border-b`）を外す SHALL。名前の編集とメニューの働きは変えない。

#### Scenario: リストの詳細のヘッダーも下の画面の形にそろう
- **WHEN** リストの詳細を開く
- **THEN** ヘッダーの背景は `var(--theme-bar)` で、上の内側の余白に `env(safe-area-inset-top)` を含み、名前「戻る」のボタンは 44×44px 以上で、リストの名前を押すと今までどおり名前の入力に変わる

#### Scenario: グループの詳細のヘッダーも下の画面の形にそろう
- **WHEN** グループの詳細を開く
- **THEN** ヘッダーの背景は `var(--theme-bar)` で、上の内側の余白に `env(safe-area-inset-top)` を含み、`border-b` はなく、名前「戻る」のボタンは 44×44px 以上

### Requirement: ブラウザのテーマの色

システムは、ブラウザのテーマの色（`<meta name="theme-color">`。Android のステータスバーなど）を、選んでいるテーマの `--theme-bar` の色にする SHALL。meta は `ThemeProvider` が描き（React 19 が `<head>` に移す）、`viewport.themeColor` は使わない（Next は画面を移るたびに head の meta を作り直すので、後から書き換えた値が既定に戻るため）。meta はいつも 1 つで、最初の表示（サーバーで描くとき）は既定のテーマ（オレンジ）の色、テーマを読み込んだとき・切り替えたとき・画面を移ったあとも、選んでいるテーマの色にする。Web App Manifest の `theme_color` は既定のテーマの `--theme-bar`（`#c2410c`）、`background_color` は既定のテーマの背景（`--theme-surface` の `#fef7ee`）にする。

#### Scenario: 最初の表示のテーマの色は既定のテーマの色
- **WHEN** `localStorage` にテーマがない状態で `ThemeProvider` を出す
- **THEN** `<meta name="theme-color">` は 1 つで、`content` は `#c2410c`。ルートのレイアウトの `viewport` に `themeColor` はない

#### Scenario: テーマを切り替えるとブラウザのテーマの色も変わる
- **WHEN** `ThemeProvider` の中で `setTheme("blue")` を呼ぶ
- **THEN** `<meta name="theme-color">` の `content` は `#2563eb` になる

#### Scenario: 保存してあったテーマを読み込むとブラウザのテーマの色も変わる
- **WHEN** `localStorage` に `theme=coral` がある状態で `ThemeProvider` を出す
- **THEN** `<meta name="theme-color">` の `content` は `#e11d48` になる

#### Scenario: テーマを変えたあと別の画面に移ってもブラウザのテーマの色はそのまま
- **WHEN** 設定の画面でテーマをブルーにしてから、下のナビで別の画面に移る（E2E）
- **THEN** `<meta name="theme-color">` は 1 つだけで、`content` は `#2563eb` のまま

#### Scenario: manifest の色は既定のテーマに合う
- **WHEN** `manifest()` を呼ぶ
- **THEN** `theme_color` は `#c2410c`、`background_color` は `#fef7ee`、`display` は `standalone` のまま

### Requirement: タッチの挙動の抑止

システムは、ブラウザらしいタッチの挙動を、画面全体で抑える SHALL（`globals.css`）。

- タップしたときのハイライトを出さない（`-webkit-tap-highlight-color: transparent`）
- ダブルタップの拡大を止める（`touch-action: manipulation`）
- 長押しのメニュー（リンクのプレビューなど）と文字の選択を止める（`body` に `-webkit-touch-callout: none`・`user-select: none`）
- 画像をドラッグで持ち出せないようにする（`img` に `-webkit-user-drag: none`）

ホームの商品のカードの長押しで選ぶモードに入る働き（#256）は変えない。

#### Scenario: 画面全体でハイライトと拡大と選択を止める
- **WHEN** `globals.css` を読む
- **THEN** `-webkit-tap-highlight-color: transparent`、`touch-action: manipulation`、`body` の `-webkit-touch-callout: none` と `user-select: none`、`img` の `-webkit-user-drag: none` がある

### Requirement: スクロールの端の挙動

システムは、画面全体のゴムのようなスクロールと引っ張っての再読み込みを止める SHALL（`html`・`body` に `overscroll-behavior: none`）。ボトムシートの中のスクロールは後ろの画面に伝えない（`overscroll-behavior: contain`）。ゴムのスクロールや起動の直後に白が見えないよう、`html` の背景を `var(--theme-surface)` にする。

#### Scenario: 画面全体のゴムのスクロールを止めて背景はテーマの色
- **WHEN** `globals.css` を読む
- **THEN** `html` と `body` に `overscroll-behavior: none` があり、`html` の背景は `var(--theme-surface)`

#### Scenario: ボトムシートの中のスクロールは後ろに伝わらない
- **WHEN** `BottomSheet` を開く
- **THEN** 中身のスクロールする要素に `overscroll-behavior: contain`（`overscroll-contain`）が付いている

### Requirement: 画面の下の safe-area

システムは、画面の下に固定した部品と画面の下の余白に、下の safe-area（`env(safe-area-inset-bottom)`）を足し、ホームバーと下のナビに重ならないようにする SHALL。下のナビの高さ（`4rem` + 下の safe-area）は CSS 変数 `--bottom-nav-h` に置き、下のナビの上に置く部品はそれを基準にする。

- 下のナビ: 内側の下の余白に `env(safe-area-inset-bottom)` を足す（タブの押せる高さは 56px のまま）
- 下のナビのある画面の中身の下の余白（`AppLayout`）: FAB なしは `pb-[var(--bottom-nav-h)]`、FAB ありは `pb-[calc(var(--bottom-nav-h)+5rem)]`
- ボトムシートの中身: 内側の下の余白に `env(safe-area-inset-bottom)` を足す

#### Scenario: 下のナビは下の safe-area の分だけ余白を持つ
- **WHEN** `BottomNav` を出す
- **THEN** `nav` 要素の下の内側の余白に `env(safe-area-inset-bottom)` が含まれ、各タブの最小の高さは 56px のまま

#### Scenario: 下のナビのある画面の中身は下の safe-area の分も空ける
- **WHEN** `AppLayout` を下のナビありで出す（FAB あり・なしの両方）
- **THEN** `main` は FAB なしで `pb-[var(--bottom-nav-h)]`、FAB ありで `pb-[calc(var(--bottom-nav-h)+5rem)]` のクラスを持ち、`globals.css` の `--bottom-nav-h` は `calc(4rem + env(safe-area-inset-bottom))`

#### Scenario: ボトムシートの中身は下の safe-area の分だけ余白を持つ
- **WHEN** `BottomSheet` を開く
- **THEN** 中身の要素の下の内側の余白に `env(safe-area-inset-bottom)` が含まれる

### Requirement: 画面の下に浮かぶ部品の位置

システムは、画面の下に浮かぶ部品を、下のナビとホームバーに重ならない位置に置く SHALL。

- 下のナビの上に置く部品: ホームの追加のボタン（FAB）・データの取り込みの知らせ（`DataMergeStatus`）・パスキーの案内（`PasskeyPrompt`）・更新の知らせ（`UpdateAvailableToast`）は `bottom-[calc(var(--bottom-nav-h)+1rem)]`、選ぶモードの操作のバーは `bottom-[var(--bottom-nav-h)]`、ログインの案内（`LoginPromotionBanner`）は FAB の上（`bottom-[calc(var(--bottom-nav-h)+5rem)]`）
- 下のナビのない画面の下に置く部品: リストの詳細の商品がないときの FAB は `bottom-[calc(1.5rem+env(safe-area-inset-bottom))]`

#### Scenario: ホームの追加のボタンと選ぶモードのバーは下の safe-area の上に置く
- **WHEN** ホームを開く、またはホームで商品を長押しして選ぶモードに入る
- **THEN** 追加のボタン（`fab-add-item`）は `bottom-[calc(var(--bottom-nav-h)+1rem)]`、選ぶモードの操作のバーは `bottom-[var(--bottom-nav-h)]` のクラスを持つ

#### Scenario: 下のナビの上の知らせと案内は下のナビに重ならない
- **WHEN** `DataMergeStatus`・`PasskeyPrompt`・`UpdateAvailableToast`・`LoginPromotionBanner` を出す
- **THEN** 前の 3 つは `bottom-[calc(var(--bottom-nav-h)+1rem)]`、`LoginPromotionBanner` は `bottom-[calc(var(--bottom-nav-h)+5rem)]` のクラスを持つ

#### Scenario: 商品がないリストの詳細の追加のボタンはホームバーの上に置く
- **WHEN** 商品がないリストの詳細を開く
- **THEN** 追加のボタンは `bottom-[calc(1.5rem+env(safe-area-inset-bottom))]` のクラスを持つ

### Requirement: 上の safe-area と画面の高さ

ヘッダーのない画面（ログイン・初回の表示名・オフライン）は、上の内側の余白に `env(safe-area-inset-top)` を足す SHALL。画面の上に固定した DB の知らせ（`src/lib/db/provider.tsx`）は、`top-[env(safe-area-inset-top)]` に置く SHALL。画面の高さの最小は、`min-h-screen`（`100vh`）ではなく `min-h-dvh`（`100dvh`）にする SHALL（`AppLayout`・ログイン・初回の表示名・オフライン）。

#### Scenario: 画面の高さは dvh で決める
- **WHEN** `AppLayout`・ログインの画面・初回の表示名の画面・オフラインの画面を出す
- **THEN** 一番外の要素は `min-h-dvh` で、`min-h-screen` は使っていない

#### Scenario: ヘッダーのない画面は上の safe-area の分だけ余白を持つ
- **WHEN** ログインの画面・初回の表示名の画面・オフラインの画面を出す
- **THEN** 一番外の要素の上の内側の余白に `env(safe-area-inset-top)` が含まれる

#### Scenario: 画面の上の DB の知らせはステータスバーの下に出る
- **WHEN** DB の知らせ（`DBProvider` の上に固定した表示）を出す
- **THEN** その要素は `top-[env(safe-area-inset-top)]` のクラスを持ち、`top-0` ではない

### Requirement: 押したときの反応

システムは、次のものを押している間、見た目で反応を返す SHALL（`active:` の状態で、背景を薄く重ねるか少し縮める）。

- 下のナビの各タブ
- ヘッダーの「戻る」のボタン・リンク
- リストの詳細のヘッダーの「戻る」と「メニュー」のボタン

キーボードのフォーカスのリングは `focus-visible` のときだけ出す（押しただけでは出さない）。

#### Scenario: 下のナビのタブは押すと反応する
- **WHEN** `BottomNav` を出す
- **THEN** 各タブのリンクに `active:` の見た目の指定があり、`focus:outline-none` だけでフォーカスを消していない（`focus-visible` のリングがある）

#### Scenario: ヘッダーの戻るボタンは押すと反応する
- **WHEN** `showBackButton` 付きの `Header` を、`backHref` ありとなしで出す
- **THEN** どちらの「戻る」にも `active:` の見た目の指定と、`focus-visible` のときだけのリングがある

#### Scenario: リストの詳細の戻るとメニューは押すと反応する
- **WHEN** リストの詳細を開く
- **THEN** 「戻る」と「メニュー」のボタンに `active:` の見た目の指定がある

### Requirement: 読み込み中の表示

システムは、画面のデータを読み込んでいる間、スピナーではなく、内容の形に似た灰色の帯（スケルトン）を出す SHALL（`LoadingPage`）。帯は `role="status"`・`aria-label="読み込み中"` を持つ 1 つの要素の中に置き、帯そのものは支援技術から隠す（`aria-hidden`）。帯の点滅（`animate-pulse`）は、`prefers-reduced-motion: reduce` のとき止める（`motion-reduce:animate-none`）。端末の DB を開けないときの案内（sync「端末の DB を開けないときの案内」）が出ている間は、帯を出さない。

#### Scenario: 読み込み中は読み込み中と伝わるスケルトンが出る
- **WHEN** `LoadingPage` を出す
- **THEN** 名前「読み込み中」の `status` があり、その中に `aria-hidden` の帯が 1 つ以上あり、回るスピナー（`animate-spin`）はない

#### Scenario: 視差効果を減らす設定では帯が点滅しない
- **WHEN** `LoadingPage` を出す
- **THEN** 点滅する帯には `motion-reduce:animate-none` が付いている

#### Scenario: 端末の DB を開けない案内が出ている間は帯を出さない
- **WHEN** 案内が出ている間に `LoadingPage` を出す
- **THEN** 灰色の帯はなく、案内が消えると帯が出る

### Requirement: 画面を開いたときのフェードイン

システムは、`AppLayout` の中身（`main`）を、画面を開いたときに短く（200ms 以下）フェードインさせる SHALL。アニメーションは `opacity` だけを変え（`transform` は使わない。`main` の中の固定の部品の基準が変わるため）、`animation-fill-mode` は `none` にする。`prefers-reduced-motion: reduce` のときは動かさない。ヘッダーと下のナビは動かさない（中身だけ）。

#### Scenario: 画面の中身はフェードインする
- **WHEN** `AppLayout` を出す
- **THEN** `main` にフェードインのアニメーションのクラスが付き、`globals.css` のそのアニメーションは 200ms 以下で、keyframes は `opacity` だけを変え `transform` を含まず、fill-mode は `forwards`・`both` ではない

#### Scenario: 視差効果を減らす設定ではフェードインしない
- **WHEN** `globals.css` を読む
- **THEN** `prefers-reduced-motion: reduce` のとき、フェードインのアニメーションを止める指定がある

### Requirement: Preview のデプロイは本番と見分けられる

システムは、Vercel の Preview のデプロイ（`VERCEL_ENV` が `preview`）のとき、Preview 用のアイコンと「買い物メモ DEV」という名前を使い、全画面の上の中央に「DEV」の札を出さなければならない（SHALL）。それ以外の環境では、アイコンと名前を変えず、札も出してはならない（MUST NOT）。札はタップを受けず、ほかの要素の配置を変えない。

#### Scenario: Preview ではアイコンと名前が変わる

- **WHEN** Preview のデプロイで manifest とページの metadata を読む
- **THEN** 名前と題名は「買い物メモ DEV」で、ホーム画面・iOS・タブのアイコンは Preview 用の画像を指す

#### Scenario: Preview では全画面に札が出る

- **WHEN** Preview のデプロイで画面を開く
- **THEN** 上の中央に「DEV」の札が出る
- **AND** 札の下にあるボタンはそのまま押せる

#### Scenario: 本番では何も変わらない

- **WHEN** 本番のデプロイか、`VERCEL_ENV` のない手元の環境で画面を開く
- **THEN** 名前は「買い物メモ」、アイコンは今のままで、札は出ない

### Requirement: 選択と貼り付けを止めないもの

タッチの挙動を抑えても、次のものは今までどおり選択・コピー・貼り付けができる SHALL（`user-select: text`・`-webkit-touch-callout: default`）。

- 入力欄: `input`・`textarea`・`[contenteditable]`
- 選べるようにした本文: `selectable` のクラスを付けた要素とその中身（メモの中のリンクの長押しのメニューも出る）。利用規約・プライバシーポリシーの本文、リストの詳細と購入履歴の商品のメモに付ける

ホームの「買いたいもの」の一覧の商品のメモは、長押しを選ぶモードに使うので、選べないままにする。

#### Scenario: 入力欄と選べるようにした本文は選択できる
- **WHEN** `globals.css` を読む
- **THEN** `input`・`textarea`・`[contenteditable]`・`.selectable`（とその中身）に `user-select: text` と `-webkit-touch-callout: default` がある

#### Scenario: 利用規約とプライバシーポリシーの本文は選べる
- **WHEN** 利用規約の画面とプライバシーポリシーの画面を出す
- **THEN** どちらも本文を包む要素に `selectable` のクラスが付いている

#### Scenario: リストの詳細と購入履歴の商品のメモは選べる
- **WHEN** メモ「特売の日に」がある商品を、リストの詳細と購入履歴で見る
- **THEN** どちらもメモを出している要素（またはその祖先）に `selectable` のクラスが付いている

### Requirement: 画面の描画に失敗したときの画面

画面の描画に失敗したら、「画面を表示できませんでした」と、「もう一度開く」「ホームに戻る」を出さなければならない（MUST）。どちらも、アプリの中の移動ではなく、ページを読み込んで移る。ホームで失敗したときは「もう一度開く」だけを出す。直らないときに試すこととして、アプリを閉じて開き直すことを書く。エラーの中身（メッセージ・番号）は画面に出してはならない（MUST NOT）。端末の DB と、送っていない変更には触らない。

#### Scenario: 描画に失敗した画面から読み込み直せる
- **WHEN** ホーム以外の画面の描画が失敗し、「もう一度開く」を押す
- **THEN** 同じ URL のページを読み込み直す

#### Scenario: 描画に失敗した画面からホームに戻れる
- **WHEN** ホーム以外の画面の描画が失敗し、「ホームに戻る」を押す
- **THEN** ホームのページを読み込んで開く

#### Scenario: ホームで失敗したら「ホームに戻る」を出さない
- **WHEN** ホームの描画が失敗する
- **THEN** 「もう一度開く」だけが出る

#### Scenario: エラーの中身を画面に出さない
- **WHEN** 商品の名前を含むメッセージのエラーで、描画が失敗する
- **THEN** 画面に、そのメッセージも番号も出ない

### Requirement: アプリの土台ごと失敗したときの画面

すべての画面を囲むレイアウトの描画に失敗したときも、同じ文と操作の画面を出さなければならない（MUST）。テーマやスタイルのファイルを読めなくても、文が読めてボタンが押せるようにする。ページの言語は日本語にする。

#### Scenario: レイアウトが失敗しても、読み込み直せる画面が出る
- **WHEN** レイアウトの描画が失敗し、「もう一度開く」を押す
- **THEN** 「画面を表示できませんでした」が出ていて、押すと同じ URL のページを読み込み直す

### Requirement: ない URL を開いたときの画面

ない URL を開いたら、「ページが見つかりません」と「ホームに戻る」を出し、応答の状態は 404 にしなければならない（MUST）。

#### Scenario: ない URL からホームに戻れる
- **WHEN** ない URL を開き、「ホームに戻る」を押す
- **THEN** 開いたときの応答は 404 で、押すとホームが開く
