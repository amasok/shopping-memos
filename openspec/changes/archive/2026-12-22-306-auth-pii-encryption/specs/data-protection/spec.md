## ADDED Requirements

### Requirement: 認証の記録の IP と端末の情報を暗号化して保存する

サーバーは、`auth_sessions.ip_address`・`auth_sessions.user_agent`・`auth_verifications.value`・`otp_events.ip`・`login_events.ip`・`login_events.user_agent`・`auth_record_views.ip`・`auth_record_views.reason` の値を、「個人情報が入りうる値をサーバーで暗号化して保存する」と同じ方式（`s1.<鍵の版>.<本体>`、AAD はテーブルと列の名前）で暗号化して DB に書かなければならない（MUST）。これらの列は、保守用の API の `encrypt`・`rekey`・`status` の対象に入る。

#### Scenario: ログインしたセッションの IP と User-Agent は暗号文で保存される
- **WHEN** IP `203.0.113.5`・User-Agent「TestBrowser/1.0」からメールのコードでログインする
- **THEN** DB の `auth_sessions.ip_address`・`user_agent` は `s1.` で始まり、`203.0.113.5` と「TestBrowser/1.0」を含まない
- **AND** そのセッションで保護された tRPC の手続きを呼べる

#### Scenario: IP と User-Agent が取れないログインもできる
- **WHEN** IP のヘッダも User-Agent もない要求でログインする
- **THEN** ログインでき、そのセッションで保護された tRPC の手続きを呼べる

#### Scenario: コードの送信と照合の記録の IP は暗号文で保存される
- **WHEN** IP `203.0.113.5` からコードを送り、照合する
- **THEN** 増えた `otp_events` の行の `ip` はどれも `s1.` で始まり、復号すると `203.0.113.5` になる

#### Scenario: パスキーの登録を始めても検証の表にメールアドレスは残らない
- **WHEN** `taro@example.com` の利用者が、パスキーの登録のオプションを取る
- **THEN** `auth_verifications` のどの列にも `taro@example.com` は入っていない
- **AND** 続けてパスキーを登録できる

#### Scenario: 鍵の入れ替えは認証の記録の列にも効く
- **WHEN** 版 1 の鍵で書いたセッションと `otp_events` の行がある状態で、有効な版を 2 にして rekey を残りが 0 になるまで呼ぶ
- **THEN** それらの IP と User-Agent は `s1.2.` で始まり、復号すると元の値になる

### Requirement: 認証の記録のメールと IP は HMAC で照合する

サーバーは、`auth_verifications.identifier`・`otp_events.ip_hash`・`rate_limits.key` に、元の値の HMAC-SHA256 だけを書き、照合と回数の計算はその値で行わなければならない（MUST）。HMAC の鍵は `OTP_EVENT_HMAC_KEY` から用途ごとに別々に導き、同じ元の値でも用途が違えば違う値になる。`ip_hash` は NULL にならない。

#### Scenario: コードを送っても検証の表にメールアドレスは残らない
- **WHEN** `taro@example.com` にログインのコードを送る
- **THEN** `auth_verifications` のどの列にも `taro@example.com` と `sign-in-otp-` は入っていない
- **AND** そのコードでログインできる

#### Scenario: まちがったコードの後の書き直しでもメールアドレスは残らない
- **WHEN** コードを送り、まちがったコードを 1 回入力する
- **THEN** `auth_verifications` のどの列にもメールアドレスは入っておらず、続けて正しいコードを入力するとログインできる

#### Scenario: 同じ IP の記録は同じ ip_hash になり、24 時間の上限が効く
- **WHEN** 同じ IP から、別々のアドレスへ 24 時間に 21 回、1 分の上限を超えない間隔で送信する
- **THEN** 記録された `ip_hash` はすべて同じ値で、21 回目のメールは送られない

#### Scenario: ロックは IP を変えると別に数える
- **WHEN** ある「アドレス × IP」が照合の失敗でロックされた後、同じアドレスのコードを別の IP から送る
- **THEN** 別の IP からの送信はロックを理由に見送られない

#### Scenario: 1 分の回数制限の表に IP は残らない
- **WHEN** IP `203.0.113.5` からコードの送信を 4 回続けて呼ぶ
- **THEN** 4 回目は 429 で断られ、`rate_limits.key` に `203.0.113.5` は入っていない

#### Scenario: 用途が違えば HMAC の値も違う
- **WHEN** 同じ文字列を、検証の識別子・IP・回数制限のキーの 3 つの用途でハッシュにする
- **THEN** 3 つの値はどれも違い、`OTP_EVENT_HMAC_KEY` をそのまま鍵にした HMAC とも違う

### Requirement: 不正ログインの調査で認証の記録を復号して見る

サーバーは、`POST /api/maintenance/auth-records` で、メールアドレスを 1 つ指定した要求に、その利用者のログイン履歴・今のセッション・`otp_events` の記録・過去の閲覧の記録を、復号して返さなければならない（MUST）。使えるのは `AUTH_INVESTIGATION_TOKEN`（32 文字以上で、`MAINTENANCE_TOKEN` と別の値）を持つ人だけにする。返す前に、日時・対象の利用者・理由・要求元の IP を `auth_record_views` に記録し、記録できなければ何も返してはならない（MUST NOT）。種類ごとに新しい順に 500 件まで返し、続きがあれば、続きを取るための値を返す。残す期間を過ぎた記録は返さない。応答にセッションのトークン・メールアドレス・ハッシュの値を入れてはならない（MUST NOT）。

#### Scenario: 利用者の認証の記録を復号して返す
- **WHEN** 正しいトークンで、2 回ログインした利用者のメールアドレスと理由を送る
- **THEN** 2 件のログイン履歴（日時・方法・IP・User-Agent）、今のセッション、コードの送信と照合の記録（日時・種類・IP）が平文で返る
- **AND** 応答にセッションのトークン・メールアドレス・ハッシュの値は入っていない

#### Scenario: 見たことが記録に残る
- **WHEN** 正しいトークンで、ある利用者の記録を 2 回見る
- **THEN** `auth_record_views` に 2 行が増え、2 回目の応答には 1 回目の閲覧の日時・理由・要求元の IP と、全利用者の直近 30 日の閲覧の件数が入っている

#### Scenario: 500 件を超える記録も最初の 1 件まで見られる
- **WHEN** ログイン履歴が 501 件ある利用者の記録を見て、返された続きの値を付けてもう一度送る
- **THEN** 1 回目は新しい 500 件、2 回目は最も古い 1 件が返り、2 回目には続きの値がない

#### Scenario: 期限を過ぎた記録は返さない
- **WHEN** 掃除の前で、91 日前のログイン履歴が残っている利用者の記録を見る
- **THEN** その履歴は応答に入らない

#### Scenario: 閲覧を記録できなければ何も返さない
- **WHEN** `auth_record_views` への書き込みが失敗する状態で、記録を見る要求を送る
- **THEN** 中身のない 500 が返り、ログに IP・User-Agent・メールアドレス・理由は出ない

#### Scenario: いない利用者なら見つからないと返す
- **WHEN** 正しいトークンで、登録されていないメールアドレスを送る
- **THEN** `found` が false の応答が返り、ほかの人の記録は入らず、閲覧の記録も増えない
- **AND** ログには、見つからない問い合わせがあったことだけが出て、メールアドレスは出ない

#### Scenario: 復号できない値があってもほかの記録は返る
- **WHEN** 1 件のログイン履歴の IP が復号できない利用者の記録を見る
- **THEN** その IP は「読めない」印になり、ほかの値と記録は平文で返る

#### Scenario: 調査用のトークンがないか違えば 404 を返す
- **WHEN** `AUTH_INVESTIGATION_TOKEN` が未設定・32 文字未満・`MAINTENANCE_TOKEN` と同じ値のどれか、または要求のトークンが違う状態で呼ぶ
- **THEN** どれも 404 が返り、閲覧の記録は増えない

#### Scenario: 理由のない要求は断る
- **WHEN** 正しいトークンで、理由が空か 200 文字を超える要求、またはメールアドレスの形でない要求を送る
- **THEN** 400 が返り、記録は返らない
