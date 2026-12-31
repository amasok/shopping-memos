## ADDED Requirements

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

## REMOVED Requirements

### Requirement: 選択と貼り付けができるもの

**Reason**: 平文のグループと 8 文字のコードをなくすので、それだけのための Scenario と文を外す（招待コードの選択）。

**Migration**: 残りは「選択と貼り付けを止めないもの」に移す。
