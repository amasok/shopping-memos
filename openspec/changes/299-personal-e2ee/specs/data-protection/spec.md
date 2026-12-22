## MODIFIED Requirements

### Requirement: 個人情報が入りうる値をサーバーで暗号化して保存する

サーバーは、`items.name`・`items.memo`・`tags.name`・`shopping_lists.name`・`shopping_lists.location`・`list_items.name`・`list_items.memo`・`groups.name`・`users.name`・`users.email`・`passkeys.name`・`sync_operations.payload` の値を、いつも AES-256-GCM で暗号化した `s1.<鍵の版>.<本体>` の形で DB に書かなければならない（MUST）。暗号化の AAD には、テーブルと列の名前を入れる。読み出すときは復号した値を返し、画面・API・同期の結果は平文で書いていたときと同じにする。個人の行の名前・メモ・購入場所に端末が `e1.` の値を書いたとき（#299）は、復号した値は `e1.` の文字列で、サーバーはそれをそのまま返す（中身は読めない）。NULL は NULL のまま書く。暗号文の形をした入力も、そのまま書かずに暗号化する。

#### Scenario: 商品の名前とメモは暗号文で保存され、読むと元の値が返る
- **WHEN** 名前「牛乳」・メモ「低脂肪」の商品を作り、同じ商品を読む
- **THEN** DB の `items.name`・`items.memo` は `s1.` で始まり「牛乳」「低脂肪」を含まず、読んだ商品の名前とメモは「牛乳」「低脂肪」になる

#### Scenario: 同じ値を 2 回暗号化すると違う暗号文になる
- **WHEN** 同じ名前「牛乳」の商品を 2 つ作る
- **THEN** 2 つの行の `items.name` の暗号文は違い、どちらも読むと「牛乳」になる

#### Scenario: NULL のメモは NULL のまま保存する
- **WHEN** メモのない商品を作る
- **THEN** DB の `items.memo` は NULL で、読んだ商品のメモも NULL になる

#### Scenario: sync.push の操作の記録は暗号文で保存され、再送には最初の結果を返す
- **WHEN** sync.push で商品の作成を送り、同じ opId をもう一度送る
- **THEN** DB の `sync_operations.payload` は `s1.` で始まって商品の名前を含まず、2 回目の応答は duplicate で、最初の結果を reason に持つ

#### Scenario: sync.pull で返す行の名前は平文になる
- **WHEN** 暗号文で保存した商品・タグ・リスト・リストの商品（値は平文で書いたもの）がある状態で sync.pull をする
- **THEN** 返る行の名前・メモ・購入場所は平文で、`s1.` で始まる値を含まない

#### Scenario: 端末で暗号化した値は s1 で包んで保存し e1 のまま返す
- **WHEN** 個人の商品の名前に `e1.` の値を書き、sync.pull をする
- **THEN** DB の `items.name` は `s1.` で始まり、sync.pull が返す名前は書いた `e1.` の値と同じ

#### Scenario: グループの名前とメンバーの表示名は暗号文で保存され、メンバーの一覧には平文で出る
- **WHEN** グループ「家族」を作り、表示名「たろう」のユーザーがメンバーになっている状態で、メンバーの一覧を読む
- **THEN** DB の `groups.name`・`users.name` は `s1.` で始まり、一覧ではグループの名前「家族」と表示名「たろう」が返る

#### Scenario: パスキーの名前は暗号文で保存され、設定画面の一覧には平文で出る
- **WHEN** 名前の付いたパスキーを登録し、パスキーの一覧を読む
- **THEN** DB の `passkeys.name` は `s1.` で始まり、一覧には元の名前が出る

#### Scenario: 暗号文の形の入力も暗号化して保存する
- **WHEN** 名前が `s1.1.` に base64url の 38 文字を続けた文字列の商品を作り、同じスコープの一覧と sync.pull を取る
- **THEN** DB の `items.name` はその文字列を暗号化した暗号文になり、一覧と sync.pull はエラーにならず、その商品の名前は入力した文字列のまま返る
