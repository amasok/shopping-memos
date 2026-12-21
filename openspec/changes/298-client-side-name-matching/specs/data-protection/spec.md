## MODIFIED Requirements

### Requirement: 名前で比べる処理は復号してからアプリで行う

サーバーは、暗号化する列を SQL の比較・並びに使わず、スコープの行を読んで復号してからアプリで比べなければならない（MUST）。結果は、平文で比べていたときと同じにする。同期（sync.push の完了・取り消し）とゲストのデータの取り込み（sync.merge）のサーバーの処理は、名前を比べない（端末が突き合わせる。shopping「同期で届いた完了・取り消しのカタログの商品」、sync「ゲストのデータの取り込みでのタグのまとめ」）。

#### Scenario: 買い物を終えると同じスコープの同じ名前の商品が購入済みになる
- **WHEN** 個人のリストの「牛乳」をチェックして、同期（sync.push）で買い物を終える
- **THEN** 個人のカタログの「牛乳」が購入済みになり、グループのカタログの「牛乳」は変わらない

#### Scenario: ゲストのデータのマージで同じ名前の個人のタグを使い回す
- **WHEN** サーバーに暗号文で個人のタグ「食品」があるユーザーが、ログインしてゲストのタグ「食品」を取り込む
- **THEN** 新しいタグは作られず、ゲストの商品は既存の「食品」のタグに付く（突き合わせは端末がする）

#### Scenario: ゲストに同じ名前のタグが 2 つあるとサーバーのタグは 1 つになる
- **WHEN** サーバーに「食品」のタグがないユーザーが、ログインしてゲストの「食品」のタグ 2 つを取り込む
- **THEN** サーバーの個人のタグ「食品」は 1 つだけで、両方のタグの付いていた商品がそれに付く（突き合わせは端末がする）

#### Scenario: 暗号化する列を SQL の比較に使うコードがない
- **WHEN** `src/` のソースから、schema の暗号化する列を `eq`・`ne`・`like`・`ilike`・`inArray`・`notInArray`・`asc`・`desc`・`orderBy`・`groupBy`・`selectDistinct` に渡している所と、生の `sql` のテンプレートの中で使っている所を探す
- **THEN** 書き戻しのモジュールのほかには 1 つもない

#### Scenario: 暗号化する列の AAD は SQL のテーブル名と列名に合う
- **WHEN** schema の暗号化する列をすべて集める
- **THEN** どの列も、AAD のテーブル名・列名がその列の SQL のテーブル名・列名と同じ

#### Scenario: 同期と取り込みのサーバーの処理は名前の照合を使わない
- **WHEN** `src/modules/sync/` の、テストでないソースが import しているものを調べる
- **THEN** 名前で照合する関数（`findScopedCandidatesByNames`・`deleteScopedItemsByName`・`deleteCatalogItemsWithList`・`catalogMatch.ts` の `selectItemsTo*`、その中で名前を照合する `applyFinishPlan`・`applyRevertPlan`）を import していない
