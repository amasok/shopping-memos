## ADDED Requirements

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
