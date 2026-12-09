## ADDED Requirements

### Requirement: ステータスバーとヘッダーの一体化

システムは、ホーム画面に追加して開いたとき、ステータスバーの裏まで画面を描き、ヘッダーの色がステータスバーの裏まで続くようにする SHALL。`metadata.appleWebApp.statusBarStyle` は `"black-translucent"`、`viewport.viewportFit` は `"cover"` にする。ヘッダーは上の safe-area（`env(safe-area-inset-top)`）の分を内側の上に足し、見出しと操作のボタンがステータスバーに重ならないようにする。ヘッダーの背景はテーマの CSS 変数 `--theme-bar`、文字とアイコンは白にする（ステータスバーの白い文字が読めるように）。`--theme-bar` はテーマごとに、白い文字との明るさの比が 3:1 以上になる色にする（オレンジ `#ea580c`・テラコッタ `#b45309`・コーラル `#e11d48`・ブルー `#2563eb`）。拡大の禁止（`maximumScale: 1`・`userScalable: false`）は今のまま。

#### Scenario: ステータスバーは透ける形で画面は端まで描く
- **WHEN** ルートのレイアウトの `metadata` と `viewport` を読む
- **THEN** `metadata.appleWebApp.statusBarStyle` は `"black-translucent"`、`viewport.viewportFit` は `"cover"` で、`maximumScale` は 1、`userScalable` は false のまま

#### Scenario: ヘッダーは上の safe-area の分だけ内側に余白を持つ
- **WHEN** `Header` を出す
- **THEN** `header` 要素は上の内側の余白に `env(safe-area-inset-top)` を含み、画面の上に固定（`sticky`・`top-0`）されている

#### Scenario: ヘッダーはテーマの色で文字は白
- **WHEN** `Header` を出す
- **THEN** `header` 要素の背景は `var(--theme-bar)` で、見出しの文字は白、下線（`border-b`）は付いていない

#### Scenario: テーマごとのヘッダーの色は白い文字と 3:1 以上の比
- **WHEN** `globals.css` の 4 つのテーマ（orange・terracotta・coral・blue）の `--theme-bar` を読む
- **THEN** どの色も白（`#ffffff`）との明るさの比が 3:1 以上ある

### Requirement: タブの画面と下の画面のヘッダー

`Header` は、タブの画面（ホーム「買いたいもの」・買い物リスト・購入履歴・設定）と、戻るボタンのある下の画面とで形を分ける SHALL。

- タブの画面（`showBackButton` なし）: 見出し（`h1`）は左に寄せ、`text-xl`・太字。戻るボタンは出さない
- 下の画面（`showBackButton` あり）: 左に「戻る」のボタン（44×44px 以上）、見出し（`h1`）は画面の中央、右に `rightAction` の場所。`rightAction` がないときも、見出しが中央にくるよう右に同じ幅の空きを置く。見出しが長いときは 1 行で省略（…）する
- 「戻る」は、`backHref` があればそこへ、なければ履歴を 1 つ戻る（今のまま）

リストの詳細の独自のヘッダー（名前の編集・メニュー）も、下の画面と同じ色・高さ・上の safe-area・戻るボタンの大きさにそろえる SHALL。名前の編集とメニューの働きは変えない。

#### Scenario: タブの画面のヘッダーは見出しが左で大きく戻るボタンがない
- **WHEN** `title="買いたいもの"` だけを渡して `Header` を出す
- **THEN** 名前「買いたいもの」の `h1` が `text-xl` で出て、名前「戻る」のボタンもリンクもない

#### Scenario: 下の画面のヘッダーは戻るボタンが左で見出しが中央
- **WHEN** `title="タグ管理"`・`showBackButton`・`backHref="/settings"` を渡して `Header` を出す
- **THEN** 名前「戻る」のリンクは `/settings` を指して 44×44px 以上の大きさで、`h1`「タグ管理」は中央寄せで 1 行に省略される

#### Scenario: 下の画面で右の操作がなくても見出しの右に同じ幅の空きがある
- **WHEN** `rightAction` を渡さずに `showBackButton` 付きの `Header` を出す
- **THEN** 見出しの右に、戻るボタンと同じ幅の空きの要素がある

#### Scenario: リストの詳細のヘッダーも下の画面の形にそろう
- **WHEN** リストの詳細を開く
- **THEN** ヘッダーの背景は `var(--theme-bar)` で、上の内側の余白に `env(safe-area-inset-top)` を含み、名前「戻る」のボタンは 44×44px 以上で、リストの名前を押すと今までどおり名前の入力に変わる

### Requirement: ブラウザのテーマの色

システムは、ブラウザのテーマの色（`<meta name="theme-color">`。Android のステータスバーなど）を、選んでいるテーマの `--theme-bar` の色にする SHALL。最初の表示では既定のテーマ（オレンジ）の色を出し、テーマを読み込んだとき・切り替えたときに、そのテーマの色に変える。Web App Manifest の `theme_color` は既定のテーマの `--theme-bar`（`#ea580c`）、`background_color` は既定のテーマの背景（`--theme-surface` の `#fef7ee`）にする。

#### Scenario: 最初の表示のテーマの色は既定のテーマの色
- **WHEN** ルートのレイアウトの `viewport` を読む
- **THEN** `themeColor` は `#ea580c`

#### Scenario: テーマを切り替えるとブラウザのテーマの色も変わる
- **WHEN** `ThemeProvider` の中で `setTheme("blue")` を呼ぶ
- **THEN** `<meta name="theme-color">` の `content` は `#2563eb` になる

#### Scenario: 保存してあったテーマを読み込むとブラウザのテーマの色も変わる
- **WHEN** `localStorage` に `theme=coral` がある状態で `ThemeProvider` を出す
- **THEN** `<meta name="theme-color">` の `content` は `#e11d48` になる

#### Scenario: manifest の色は既定のテーマに合う
- **WHEN** `manifest()` を呼ぶ
- **THEN** `theme_color` は `#ea580c`、`background_color` は `#fef7ee`、`display` は `standalone` のまま

### Requirement: タッチの挙動の抑止

システムは、ブラウザらしいタッチの挙動を、画面全体で抑える SHALL（`globals.css`）。

- タップしたときのハイライトを出さない（`-webkit-tap-highlight-color: transparent`）
- 画面全体のゴムのようなスクロールと引っ張っての再読み込みを止める（`html`・`body` に `overscroll-behavior: none`）。ボトムシートの中のスクロールは後ろの画面に伝えない（`overscroll-behavior: contain`）
- ダブルタップの拡大を止める（`touch-action: manipulation`）
- 長押しのメニュー（リンクのプレビューなど）と文字の選択を止める（`body` に `-webkit-touch-callout: none`・`user-select: none`）
- 画像をドラッグで持ち出せないようにする（`img` に `-webkit-user-drag: none`）

ホームの商品のカードの長押しで選ぶモードに入る働き（#256）は変えない。

#### Scenario: 画面全体でハイライトとゴムのスクロールと拡大と選択を止める
- **WHEN** `globals.css` を読む
- **THEN** `-webkit-tap-highlight-color: transparent`、`html` と `body` の `overscroll-behavior: none`、`touch-action: manipulation`、`body` の `-webkit-touch-callout: none` と `user-select: none`、`img` の `-webkit-user-drag: none` がある

#### Scenario: ボトムシートの中のスクロールは後ろに伝わらない
- **WHEN** `BottomSheet` を開く
- **THEN** 中身のスクロールする要素に `overscroll-behavior: contain`（`overscroll-contain`）が付いている

### Requirement: 選択と貼り付けができるもの

タッチの挙動を抑えても、次のものは今までどおり選択・コピー・貼り付けができる SHALL（`user-select: text`・`-webkit-touch-callout: default`）。

- 入力欄: `input`・`textarea`・`[contenteditable]`
- 選べるようにした本文: `select-text` のクラスを付けた要素とその中身。利用規約・プライバシーポリシーの本文と、グループの詳細の招待コードに付ける

#### Scenario: 入力欄と選べるようにした本文は選択できる
- **WHEN** `globals.css` を読む
- **THEN** `input`・`textarea`・`[contenteditable]`・`.select-text`（とその中身）に `user-select: text` と `-webkit-touch-callout: default` がある

#### Scenario: 利用規約とプライバシーポリシーの本文は選べる
- **WHEN** 利用規約の画面とプライバシーポリシーの画面を出す
- **THEN** どちらも本文を包む要素に `select-text` のクラスが付いている

#### Scenario: 招待コードは選べる
- **WHEN** 招待を受け付けているグループの詳細を開く
- **THEN** 招待コードを出している要素に `select-text` のクラスが付いている

### Requirement: 画面の下の safe-area

システムは、画面の下に固定した部品と画面の下の余白に、下の safe-area（`env(safe-area-inset-bottom)`）を足し、ホームバーに重ならないようにする SHALL。

- 下のナビ: 内側の下の余白に `env(safe-area-inset-bottom)` を足す（タブの押せる高さは 56px のまま）
- 下のナビのある画面の中身の下の余白（`AppLayout`）: 下のナビの高さに `env(safe-area-inset-bottom)` を足す。FAB のある画面も同じ
- ホームの追加のボタン（FAB）: 下のナビの上に `env(safe-area-inset-bottom)` を足した位置に置く
- 選ぶモードの操作のバー: 下のナビの上に `env(safe-area-inset-bottom)` を足した位置に置く
- ボトムシートの中身: 内側の下の余白に `env(safe-area-inset-bottom)` を足す

#### Scenario: 下のナビは下の safe-area の分だけ余白を持つ
- **WHEN** `BottomNav` を出す
- **THEN** `nav` 要素の下の内側の余白に `env(safe-area-inset-bottom)` が含まれ、各タブの最小の高さは 56px のまま

#### Scenario: 下のナビのある画面の中身は下の safe-area の分も空ける
- **WHEN** `AppLayout` を下のナビありで出す（FAB あり・なしの両方）
- **THEN** `main` の下の余白は `env(safe-area-inset-bottom)` を含み、FAB ありはなしより大きい

#### Scenario: ホームの追加のボタンと選ぶモードのバーは下の safe-area の上に置く
- **WHEN** ホームを開く、またはホームで商品を長押しして選ぶモードに入る
- **THEN** 追加のボタン（`fab-add-item`）と選ぶモードの操作のバーの下の位置は `env(safe-area-inset-bottom)` を含む

#### Scenario: ボトムシートの中身は下の safe-area の分だけ余白を持つ
- **WHEN** `BottomSheet` を開く
- **THEN** 中身の要素の下の内側の余白に `env(safe-area-inset-bottom)` が含まれる

### Requirement: 上の safe-area と画面の高さ

ヘッダーのない画面（ログイン・初回の表示名・オフライン）は、上の内側の余白に `env(safe-area-inset-top)` を足す SHALL。画面の高さの最小は、`min-h-screen`（`100vh`）ではなく `min-h-dvh`（`100dvh`）にする SHALL（`AppLayout`・ログイン・初回の表示名・オフライン）。

#### Scenario: 画面の高さは dvh で決める
- **WHEN** `AppLayout`・ログインの画面・初回の表示名の画面・オフラインの画面を出す
- **THEN** 一番外の要素は `min-h-dvh` で、`min-h-screen` は使っていない

#### Scenario: ヘッダーのない画面は上の safe-area の分だけ余白を持つ
- **WHEN** ログインの画面・初回の表示名の画面・オフラインの画面を出す
- **THEN** 一番外の要素の上の内側の余白に `env(safe-area-inset-top)` が含まれる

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

システムは、画面のデータを読み込んでいる間、スピナーではなく、内容の形に似た灰色の帯（スケルトン）を出す SHALL（`LoadingPage`）。帯は `role="status"`・`aria-label="読み込み中"` を持つ 1 つの要素の中に置き、帯そのものは支援技術から隠す（`aria-hidden`）。帯の点滅（`animate-pulse`）は、`prefers-reduced-motion: reduce` のとき止める（`motion-reduce:animate-none`）。

#### Scenario: 読み込み中は読み込み中と伝わるスケルトンが出る
- **WHEN** `LoadingPage` を出す
- **THEN** 名前「読み込み中」の `status` があり、その中に `aria-hidden` の帯が 1 つ以上あり、回るスピナー（`animate-spin`）はない

#### Scenario: 視差効果を減らす設定では帯が点滅しない
- **WHEN** `LoadingPage` を出す
- **THEN** 点滅する帯には `motion-reduce:animate-none` が付いている

### Requirement: 画面を開いたときのフェードイン

システムは、`AppLayout` の中身（`main`）を、画面を開いたときに短く（200ms 以下）フェードインさせる SHALL。`prefers-reduced-motion: reduce` のときは動かさない。ヘッダーと下のナビは動かさない（中身だけ）。

#### Scenario: 画面の中身はフェードインする
- **WHEN** `AppLayout` を出す
- **THEN** `main` にフェードインのアニメーションのクラスが付き、`globals.css` のそのアニメーションは 200ms 以下

#### Scenario: 視差効果を減らす設定ではフェードインしない
- **WHEN** `globals.css` を読む
- **THEN** `prefers-reduced-motion: reduce` のとき、フェードインのアニメーションを止める指定がある
