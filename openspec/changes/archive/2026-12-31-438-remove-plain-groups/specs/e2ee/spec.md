## ADDED Requirements

### Requirement: 個人の行の値を端末で暗号化する

ログイン中で鍵を持つ利用者の端末は、個人の行（`group_id` が NULL）の `items.name`・`items.memo`・`tags.name`・`shopping_lists.name`・`shopping_lists.location`・`list_items.name`・`list_items.memo` を、サーバーに送る前に、個人のデータの鍵で AES-256-GCM で暗号化した `e1.p<版>.<本体>` の形にしなければならない（MUST）。AAD にはテーブル・列・行の ID を入れる。グループの行は group-e2ee の仕様に従う。NULL は NULL のまま送る。画面には復号した値を出し、結果は平文のときと同じにする。

#### Scenario: 個人の商品の名前とメモは e1 の形で送られる
- **WHEN** 鍵を持つ利用者が、個人の商品「牛乳」をメモ「低脂肪」で作って同期する
- **THEN** sync.push の patch の `name`・`memo` は `e1.p1.` で始まり「牛乳」「低脂肪」を含まず、サーバーの DB の値を `s1.` から解いても `e1.` の文字列で、端末の画面には「牛乳」「低脂肪」が出る

#### Scenario: 別の行の暗号文に付け替えられた値は解けない
- **WHEN** 商品 A の `name` の `e1.` の値を、商品 B の `name` に入れて端末で読む
- **THEN** 復号は失敗し、商品 B の名前は「（読めない値）」と出る

#### Scenario: 解けない値はリストに写さない
- **WHEN** 名前が解けない商品を選んで、リストに追加する
- **THEN** 追加は断られ、`e1.` の文字列を名前とするリストの商品は作られない

#### Scenario: 同じ値を 2 回暗号化すると違う暗号文になる
- **WHEN** 同じ名前「牛乳」の個人の商品を 2 つ作る
- **THEN** 2 つの `name` の `e1.` の値は違い、どちらも「牛乳」と出る

### Requirement: サーバーは届いた値の形・大きさ・鍵だけを確かめる

サーバーは、sync.push・sync.merge・`e2ee.reencrypt` で届いた暗号化する列の値を、`e1.` なら形（`e1.p<版>.<base64url>`）・本体が 28 バイト以上で「列の上限のバイト数 + 28」以下・版が利用者の今の世代と同じことで、平文なら UTF-8 のバイト数が列の上限のバイト数（今の文字数の上限の 3 倍）以下であることで確かめなければならない（MUST）。合わない値の操作は rejected にし、ほかの操作は止めない。個人の行への、鍵のない利用者の `e1.` の値は断る。グループの行の値は group-e2ee の仕様に従う。

#### Scenario: 上限の文字数の日本語の名前は平文でも通る
- **WHEN** 鍵のない利用者が、100 文字の日本語の名前の商品を送る
- **THEN** 操作は applied になる

#### Scenario: 上限のバイト数を超える平文は断る
- **WHEN** 301 バイトの平文の名前の商品を送る
- **THEN** その操作は rejected になる

#### Scenario: 本体が大きすぎる e1 の値は断る
- **WHEN** 本体が 300 + 28 バイトを超える `e1.` の名前を送る
- **THEN** その操作は rejected になる

#### Scenario: 今の世代でない e1 の値は断る
- **WHEN** 世代 2 の利用者が、`e1.p1.` の名前を送る
- **THEN** その操作は `E2EE_KEY_OUTDATED` で rejected になる

#### Scenario: グループの行に個人の鍵の値は書けない
- **WHEN** グループの商品の名前に `e1.p1.` の値を送る
- **THEN** その操作は `E2EE_NOT_ALLOWED_IN_GROUP` で rejected になる

### Requirement: 利用者の移行の状態と、受け付ける同期の版

サーバーは、`e1.` を知らない版 2 以下の sync.push・sync.pull・sync.merge を、利用者の状態によらず `CLIENT_TOO_OLD` で断らなければならない（MUST。sync「同期のプロトコルの版と古い端末」）。`migrated_at` が入った後は、その利用者の個人の行の暗号化する列に平文を書けない（`E2EE_PLAINTEXT_REJECTED`）。端末は、鍵を開いたら先に `e2ee.startEncryption` を呼び、キューの個人の行の平文を暗号化してから送る。

#### Scenario: 暗号化を始めた利用者の古いアプリは更新に進む
- **WHEN** `encryption_started_at` のある利用者が、版 2 で sync.pull を呼ぶ
- **THEN** `CLIENT_TOO_OLD` のエラーになり、サーバーの行は変わらない

#### Scenario: 暗号化を止めるスイッチは始めていない利用者だけを止める
- **WHEN** `E2EE_START_ENCRYPTION=off` で、`encryption_started_at` のない利用者と、移行済みの利用者が、それぞれ `e2ee.startEncryption` を呼ぶ
- **THEN** 始めていない利用者は断られて平文で同期を続け、移行済みの利用者は成功が返って `e1.` で同期を続ける

#### Scenario: 鍵を準備しただけの利用者は平文のまま同期できる
- **WHEN** 鍵の組があり `encryption_started_at` のない利用者が、版 3 で平文の操作を sync.push で送る
- **THEN** 操作は今までどおり当たる

#### Scenario: 移行済みの利用者の個人の行に平文は書けない
- **WHEN** `migrated_at` のある利用者が、個人の商品の名前に平文を送る
- **THEN** その操作は `E2EE_PLAINTEXT_REJECTED` で rejected になり、行は変わらない

#### Scenario: 移行済みの判定と同時に届いた平文は残らない
- **WHEN** 平文の個人の行が 0 件の利用者の `completeMigration` と、同じ利用者の個人の商品の平文の push を同時に流す
- **THEN** push が先に当たれば `completeMigration` は `E2EE_MIGRATION_INCOMPLETE` になり、後なら push が `E2EE_PLAINTEXT_REJECTED` になる。平文が残ったまま `migrated_at` が入ることはない

#### Scenario: 前に積んだ平文の操作はほかの端末の移行の後も e1 で届く
- **WHEN** 端末 B のキューに、更新の前に積んだ個人の商品の名前の変更（平文）が残ったまま、端末 A が移行を済ませ、その後に B を段階 3 にして鍵を開く
- **THEN** B は送る前にその操作の値を `e1.` に書き換え、操作は applied になる

#### Scenario: 移行済みと知っている端末は個人の行の平文を受け入れない
- **WHEN** 移行済みの利用者の段階 3 の端末が、pull で個人の商品の名前に平文を受ける
- **THEN** その名前は「（読めない値）」と出て、端末がその値を `e1.` にして送ることはない

#### Scenario: 鍵が閉じている間は同期を止める
- **WHEN** 段階 3 の端末で鍵が開いていない
- **THEN** sync.push と sync.pull は呼ばれず、解除の画面が出る

### Requirement: 前からある個人のデータを暗号化し直す

端末は、暗号化を始めた後、`e2ee.pendingRows` で自分の個人の行の平文の値（論理削除された行を含む）を受け取り、暗号化して `e2ee.reencrypt` で送り、対象が 0 件になったら `e2ee.completeMigration` を呼ばなければならない（MUST）。鍵が開いたら、push の前に、キューの個人の行の平文を `e1.` に書き換える。`pendingMerge` の行は端末では平文のまま置き、送る直前に今の鍵で暗号化する。`list_items` が個人の行かは、親のリストで決める。

#### Scenario: 平文の商品が暗号化し直される
- **WHEN** 平文の個人の商品が 3 件ある利用者が鍵を開き、移行が終わる
- **THEN** 3 件の `name` は `e1.` になり、`migrated_at` が入り、画面の名前は変わらない

#### Scenario: 論理削除された行も暗号化し直される
- **WHEN** 平文の名前の論理削除された個人の商品がある利用者の移行が終わる
- **THEN** その行の `name` も `e1.` になる

#### Scenario: 途中で閉じても続きから移行する
- **WHEN** 移行の途中でアプリを閉じ、もう一度開いて鍵を開く
- **THEN** 残りの平文の行だけが暗号化し直され、移行が終わる

## MODIFIED Requirements

### Requirement: 暗号化し直しと移行済みの判定のサーバーの規則

サーバーは、`reencrypt` を、本人の個人の行で、`updated_at` が送られた `baseUpdatedAt` と同じで、列の今の値が平文で、送られた値が今の世代の `e1.` の行にだけ当てなければならない（MUST）。`field_modified_at` は変えずに `updated_at` を進める。グループを消したときは group-e2ee の仕様に従う。`completeMigration` は、利用者の鍵の組の行をロックしてから、対象が 0 件のときだけ `migrated_at` を入れ、同じトランザクションで、その利用者の `created_at` が `migrated_at` より前の `sync_operations` を消す。

#### Scenario: 読んだ後に書き換えられた行は上書きしない
- **WHEN** `pendingRows` で平文「牛乳」を受け取った後、ほかの端末が名前を「豆乳」に変えてから、`reencrypt` が届く
- **THEN** その行は飛ばされ、名前は「豆乳」のままで、次の `pendingRows` にまた出る

#### Scenario: 暗号化し直しでは LWW の時刻を変えない
- **WHEN** `reencrypt` が行の名前を `e1.` に書き換える
- **THEN** その行の `field_modified_at` は前と同じで、`updated_at` は進み、ほかの端末の次の pull にその行が出る

#### Scenario: ほかの利用者の行は暗号化し直せない
- **WHEN** 利用者 A が、利用者 B の商品の ID で `reencrypt` を送る
- **THEN** その行は書き換わらず、件数に含まれない

#### Scenario: 平文が残っていると移行済みにならない
- **WHEN** 平文の個人の行が 1 件残っている状態で `completeMigration` を呼ぶ
- **THEN** `E2EE_MIGRATION_INCOMPLETE` が返り、`migrated_at` は入らない

#### Scenario: 移行済みになると古い操作の記録が消える
- **WHEN** 平文の patch の `sync_operations` が残っている利用者の `completeMigration` が通る
- **THEN** その利用者の `created_at` が `migrated_at` より前の `sync_operations` の行はなくなり、ほかの利用者の行は残る

#### Scenario: 暗号化し直しは個人の行で今の世代の値だけを書く
- **WHEN** グループのリストの商品の ID、または今の世代でない `e1.` の値で `reencrypt` を送る
- **THEN** その行は書き換わらず、件数に含まれない

## REMOVED Requirements

### Requirement: 個人のデータの値を端末で暗号化する

**Reason**: 平文のグループと 8 文字のコードをなくすので、それだけのための Scenario と文を外す（平文のグループの商品）。

**Migration**: 残りは「個人の行の値を端末で暗号化する」に移す。

### Requirement: サーバーは値の形と大きさだけを確かめる

**Reason**: 平文のグループと 8 文字のコードをなくすので、それだけのための Scenario と文を外す（平文のグループの行の値）。

**Migration**: 残りは「サーバーは届いた値の形・大きさ・鍵だけを確かめる」に移す。

### Requirement: 利用者ごとの移行の状態と同期の版

**Reason**: 平文のグループと 8 文字のコードをなくすので、それだけのための Scenario と文を外す（平文のグループの行への書き込み）。

**Migration**: 残りは「利用者の移行の状態と、受け付ける同期の版」に移す。

### Requirement: 既存のデータを暗号化し直す

**Reason**: 平文のグループと 8 文字のコードをなくすので、それだけのための Scenario と文を外す（平文のグループを消したときの移行）。

**Migration**: 残りは「前からある個人のデータを暗号化し直す」に移す。
