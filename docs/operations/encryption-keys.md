# 列の暗号化の鍵と書き戻し（#297）

サーバーの DB の、個人情報が入りうる列（商品・タグ・リストの名前とメモ、グループの名前、ユーザーの名前とメール、パスキーの名前、同期の操作の記録、認証の記録の IP・ブラウザの情報など（#306。下の 8））は、アプリが AES-256-GCM で暗号化して保存する。この文書は、鍵の置き方・既存の値の書き戻し・鍵の入れ替え・後始末の手順をまとめる。設計は `openspec/changes/archive/2026-12-21-297-server-field-encryption/design.md`。

## 1. 環境変数

| 名前 | 中身 | Vercel での種類 |
|------|------|----------------|
| `FIELD_ENCRYPTION_KEYS` | `<版>:<base64 の 32 バイト>` をカンマで並べたもの（例: `1:...,2:...`） | Sensitive |
| `FIELD_ENCRYPTION_ACTIVE_KEY` | 書くときに使う版（例: `1`） | 秘密ではない（Sensitive でもよい） |
| `EMAIL_LOOKUP_KEY` | メールの HMAC の鍵（base64 の 32 バイト）。`OTP_EVENT_HMAC_KEY` とは別の値 | Sensitive |
| `MAINTENANCE_TOKEN` | 保守用の API（`/api/maintenance/encryption`）のトークン。32 文字以上。未設定・短ければ API は 404 になる | Sensitive |

- Sensitive にすると、Vercel の画面と API から値を読み戻せない。値は自分のパスワードマネージャーにも控えておく（なくすと、その鍵で暗号化した値は二度と読めない）
- 鍵の作り方: `FIELD_ENCRYPTION_KEYS` は `echo "1:$(openssl rand -base64 32)"`、`EMAIL_LOOKUP_KEY` は `openssl rand -base64 32`、`MAINTENANCE_TOKEN` は `openssl rand -base64 48 | tr -d '\n'`
- アプリは起動時に鍵を確かめ、形が違う・32 バイトでない・有効な版が一覧にない・同じ版が 2 回ある、のどれかなら止まる。Vercel の Production と Preview では、テスト用・CI 用・開発用の鍵（`src/test/setup.ts` などに書いた値）も断る
- ローカルの開発で鍵が空なら、開発用の鍵を使う。テスト（`npm run test:db`・`npm run test:e2e:local`）はスクリプトがテスト用の鍵を入れる
- 段階 4（リリース B）から、アプリはいつも暗号化して書き、平文の値を読むとエラーにする。移行の間の切り替え `FIELD_ENCRYPTION_WRITE` は消した（Vercel に残っていても見ない。消すのは、段階 1〜3 のデプロイに戻すことがなくなってから。7 の後始末）

### Production と Preview は同じ鍵にする

Vercel の `DATABASE_URL` の項目は Production と Preview で共通で、Preview（develop）がつながる Neon の develop ブランチは本番から作られている。鍵を分けると、本番で暗号化した値が Preview で復号できず、読み出しがエラーになる。そのため **`FIELD_ENCRYPTION_KEYS`・`FIELD_ENCRYPTION_ACTIVE_KEY`・`EMAIL_LOOKUP_KEY` は Production と Preview で同じ値にする**。Development（`vercel dev` など）とローカルは別の鍵にする。

### 今の状況（2026-12-26）

| 名前・作業 | Production | Preview |
|------|-----------|---------|
| `FIELD_ENCRYPTION_KEYS`・`FIELD_ENCRYPTION_ACTIVE_KEY`・`EMAIL_LOOKUP_KEY` | 置いた | 置いた（Production と同じ値） |
| 書き戻し（3 の 3〜5）・段階 4（リリース B） | 済み | 済み |
| `VACUUM FULL`（7・8.3） | 2026-12-23 に済み | —（Reset で本番の写しになった） |
| グループの暗号化のスイッチ `E2EE_GROUP_ENCRYPTION`（9） | 2026-12-26 に `on` | `on` |
| 端末での暗号化の後の `VACUUM FULL`（9.2 の 4・12.3） | 2026-12-26 に済み（平文のグループは 0） | — |
| `status`（3・12.1） | 2026-12-26 に確かめた。平文のグループ・切り替えの途中・`undecryptable`・`purgeable` は 0。鍵の準備がまだの人の個人のデータは、サーバーの鍵だけで守られたまま残る（180 日使わないと 13 の対象になる） | — |
| Neon の develop ブランチの作り直し（7） | — | 2026-12-24 に Reset 済み。12.3 の後の分はまだ |

## 2. 環境変数の置き方（Vercel の CLI）

リポジトリのフォルダで、`npx vercel link` 済みの状態で流す。値は対話の入力（`? Value?`）に貼り付ける（引数やシェルの履歴に残さない）。

```bash
npx vercel env add MAINTENANCE_TOKEN production --sensitive
npx vercel env add MAINTENANCE_TOKEN preview --sensitive    # 「? Git branch?」は空のまま Enter（すべての Preview）
npx vercel env ls | grep MAINTENANCE_TOKEN                 # Production と Preview の 2 行が出る
```

- 「The environment argument is deprecated」の警告は出るが、このまま動く（CLI 69 で確かめた）
- Preview に足すときは、`printf ... | npx vercel env add` のように値をパイプで渡すと「Git branch?」の問いで止まる。対話で入れる
- 値を直すときは `npx vercel env rm <名前> <環境> --yes` で消してから足し直す（同じ名前があると `add` は断られる）
- 秘密でない値（`FIELD_ENCRYPTION_ACTIVE_KEY` など）は `--sensitive` を付けずに足してもよい
- **環境変数を変えただけでは、動いているデプロイには入らない。** Vercel の画面の Deployments で、その環境の最新のデプロイを Redeploy する

## 3. 本番の手順（リリース A の後の書き戻し。Production と Preview は 2026-12-21 に済んだ）

ここに書いた `FIELD_ENCRYPTION_WRITE` は、リリース A（段階 1〜3）のコードの切り替え。段階 4 のコードはこれを見ず、いつも暗号化する。

`<url>` は本番のドメイン（`https://...`）。スクリプトはトークンを標準入力から読む（端末に貼り付けるか、`pbpaste |` で渡す）。

1. `MAINTENANCE_TOKEN` を Production と Preview に置く（2 の手順。環境ごとに別の値でよい）。`FIELD_ENCRYPTION_WRITE` は置かない（＝off）
2. リリース A（段階 1〜3）を出す。`users.email_hash` を足す migration があるので、マージの前に `migrate-production.yml` を手動で流す（当時の手順。このワークフローは #460 で消した。今の出し方は `release.md`）
3. メールの HMAC を埋める

   ```bash
   bash scripts/encryption-maintenance.sh <url> status       # 件数だけを見る（値は出ない）
   bash scripts/encryption-maintenance.sh <url> email-hash   # 残りが 0 になるまで呼ぶ
   ```

   `status` の `emailHashMissing` が 0 になったのを確かめる。重複（`duplicate`）が出たら、同じアドレスのユーザーが 2 人いる。どちらを残すか決めて手で直す
   正規化できない（`invalid`）が出たら、そのユーザーのメールがアドレスの形をしていない（今のログインの画面からは作れない、古い行の見込み）。Neon の SQL Editor で `SELECT id FROM users WHERE email_hash IS NULL` で ID を確かめ、使われていないユーザーなら消す、使われているなら正しいアドレスに直してから、もう一度 `email-hash` を流す
4. `FIELD_ENCRYPTION_WRITE=on` を Production に足して Redeploy する。これから書く値は暗号文になる
5. 既存の値を暗号化する

   ```bash
   bash scripts/encryption-maintenance.sh <url> encrypt
   bash scripts/encryption-maintenance.sh <url> status
   ```

   `status` の全部の列で `plaintext` と `undecryptable` が 0 なのを確かめる（段階 4 を出す条件）。スクリプトは、`emailHashMissing` が 0 でなければ `encrypt` を始めない
6. Preview（Neon の develop ブランチ）でも 3〜5 を同じように流す（`<url>` は develop のデプロイの URL。`FIELD_ENCRYPTION_WRITE=on` は Preview にも足して Redeploy する）。Preview は Vercel の Deployment Protection（Vercel Authentication）に守られていて、そのままでは 401 で止まる。保護は外さずに、Vercel の画面の Settings → Deployment Protection → Protection Bypass for Automation で合言葉を作り（パスワードマネージャーに保存する）、次のように環境変数で渡して流す（画面にもシェルの履歴にも出さない。スクリプトは x-vercel-protection-bypass のヘッダーを、トークンと同じく `-K -` で curl に渡す）

   ```bash
   read -rs VERCEL_AUTOMATION_BYPASS_SECRET && export VERCEL_AUTOMATION_BYPASS_SECRET   # 合言葉を貼り付けて Enter
   pbpaste | bash scripts/encryption-maintenance.sh <develop の URL> status            # トークンをコピーしてから
   unset VERCEL_AUTOMATION_BYPASS_SECRET                                               # 終わったら消す
   ```

   合言葉はプロジェクトの全部の保護されたデプロイに効くので、書き戻しが終わったら同じ画面で消す。合言葉が使えないときは、手元の開発サーバーを develop ブランチにつないで流す（4 の手順で、`.env` の `DATABASE_URL` を develop ブランチの接続文字列に、鍵を本番と同じ値にする。本番の鍵を手元に置くことになるので、終わったら `.env` から消す。5 も読む）
7. 各自のローカルの DB も、段階 4 を取り込む前に書き戻す（下の 4）

### 書き戻しの振る舞い

- 1 回の呼び出しで書くのは、全部の列を合わせて最大 `LIMIT` 行（既定 200、上限 1000。`LIMIT=500 bash scripts/...` で変える）。スクリプトは残りが 0 になるまで呼び続け、1 回で何も書けなければ止まって、残りと飛ばした件数を出す
- 1 行ずつ別のトランザクションで書き、`updated_at`・`field_modified_at` は変えない（端末の pull に出ない）。読んだ後に利用者が書き換えた行は上書きせず「飛ばした」に数える（次の呼び出しで拾う）
- 何回流しても同じ結果になる。途中で止まっても、もう一度流せばよい
- リリース A のコードの `encrypt` は `FIELD_ENCRYPTION_WRITE` が off なら断る（409）。段階 4 のコードはいつも暗号化して書くので断らない
- 段階 4 の後も `encrypt` は残してある。アプリが平文を書かないので、ふつうは 0 件で何もしない（書き戻す前のバックアップやブランチを戻したときの直しに使う）。`email-hash` は段階 4 で外した（`email_hash` が NOT NULL になり、埋める行がないため）。`email_hash` が NULL の行のある DB は、段階 4 の migration の前に、リリース A のコードで `email-hash` を流す
- 失敗したら API は中身のない 500 を返し、Vercel のログにはエラーの種類とテーブル・列の名前だけが出る（値は出ない）
- `status` の `e2ee` は、端末での暗号化（#299）の件数。`columns` は個人の行の `e1.`（`encrypted`）・平文（`plaintext`）・鍵の世代ごと（`versions`）の件数、`users` は鍵なし（`noKeys`）・鍵あり（`ready`）・暗号化中（`encrypting`）・移行済み（`migrated`）の人数。見方は 12
- `status` の `undecryptable`（暗号文の形だが復号できない）が 0 でないとき: 鍵の版が `FIELD_ENCRYPTION_KEYS` から消えている、別の鍵の環境の DB につないでいる、のどちらかが多い。どちらでもなければ、暗号化の前から「`s1.<数字>.<base64url の 38 文字以上>`」の形の平文が入っていた行の見込み（書き戻しは暗号文と区別できないので、暗号化しない。アプリでも読めない）。件数を Issue に書いて相談する

### 問題が出たとき

- 段階 4 の後は、書き込みの暗号化を止める切り替えはない。止めるにはコードを戻す
- コードを戻すとき（Instant Rollback など）は、戻し先が段階 1 より前だと暗号文を読めない（暗号文の文字列がそのまま画面に出る）。段階 1 以降のデプロイに戻す（`docs/operations/rollback.md`）。段階 4 の migration（`users.email` の一意の制約を外し、`users.email_hash` を NOT NULL）はリリース A のコードでも動くので、段階 4 から段階 1〜3 のデプロイに戻してよい（そのときは `FIELD_ENCRYPTION_WRITE=on` が残っていること）

## 4. ローカルと Preview の書き戻し

ローカルの DB（Docker の postgres）は、ローカルの開発サーバーで書き戻す。段階 4 を取り込んだ後は、平文の値を読むとエラーになり、`email_hash` が NULL の行があると段階 4 の migration（NOT NULL）が失敗する。その前に、リリース A（段階 1〜3）のコード（段階 4 の前の commit を checkout した作業ツリー。スクリプトもそのもの）の開発サーバーで次を流す（段階 4 のコードとスクリプトには `email-hash` がない。中身の要らない DB なら、段階 4 を取り込んだ後に `npm run db:reset` で作り直してもよい）。

```bash
# リリース A のコードで、.env に MAINTENANCE_TOKEN（32 文字以上）と FIELD_ENCRYPTION_WRITE="on" を入れてから
npm run dev
# 別の端末で（http は localhost と 127.0.0.1 だけ受け付ける）
bash scripts/encryption-maintenance.sh http://localhost:3000 email-hash
bash scripts/encryption-maintenance.sh http://localhost:3000 encrypt
bash scripts/encryption-maintenance.sh http://localhost:3000 status
```

## 5. 本番から作った Neon のブランチを、別の鍵の環境で使わない

本番の値は本番の鍵で暗号化されている。本番から作ったブランチ（develop ブランチ・調査用のブランチ）を、別の鍵の環境（ローカル・Development・新しく作る環境）につなぐと、暗号文を復号できず、読み出しがエラーになる。つなぐなら、その環境に本番と同じ鍵を置く（鍵がその環境に広がることになるので、必要なときだけにする）か、ブランチを本番からではなく空から作る。

## 6. 鍵の入れ替え（版を上げる）

1. 新しい鍵を作り、`FIELD_ENCRYPTION_KEYS` に `<新しい版>:<鍵>` を足す（古い鍵は残す。例: `1:...,2:...`）。Production と Preview の値を変えて Redeploy
2. `FIELD_ENCRYPTION_ACTIVE_KEY` を新しい版にして Redeploy。新しく書く値は新しい版になる
3. `bash scripts/encryption-maintenance.sh <url> rekey` を流し、`status` の `versions` に古い版が残っていないのを確かめる
4. `FIELD_ENCRYPTION_KEYS` から古い鍵を消して Redeploy

- 1 と 2 を分けるのは、デプロイの途中で古いインスタンスが新しい版の値を読めないことがないようにするため
- 古い鍵が漏れたときも同じ手順にする。ただし、古い鍵で暗号化したバックアップ（Neon の PITR）は、保存期間が過ぎるまで読める
- `OTP_EVENT_HMAC_KEY` は、値を変えて Redeploy すれば入れ替えられる（書き戻しは要らない）。起きること:
  - コードの送信と照合の回数・ロック・パスキーの登録の回数は、数え直しになる（24 時間ぶん）
  - 送ったばかりで、まだ入れていないコードは使えなくなる（送り直してもらう）。途中のパスキーの登録やログインもやり直しになる
  - `email_hash` も変わるので、入れ替えの前の `otp_events` は調査用の API（`docs/operations/auth-investigation.md`）で引けなくなる。調査の途中なら、先に見ておく
  - プッシュの登録（#376）の照合の値が合わなくなり、同じ端末が 2 件になって、オフにしても古い登録が残る。Redeploy の直後に `DELETE FROM push_subscriptions;` を流す（オンにした端末は、次にアプリを開いたときに登録し直される）
- `EMAIL_LOOKUP_KEY` は入れ替えを予定しない（入れ替えるには、新旧の鍵で引くコードと `email_hash` の計算し直しが別に要る）。退会した人のログイン履歴（90 日）とその閲覧の記録（365 日）は、アドレスを持たずにこの HMAC だけで残しているので計算し直せず、入れ替えの前に退会した人の分は調査用の API で引けなくなる（#360）。アドレスを変えた記録（`email_changes`。90 日）も、前のアドレスをこの HMAC だけで持つので、入れ替えの前に変えた人を、前のアドレスから引けなくなる（#462）

## 7. 後始末

- 書き戻しが Production と Preview で済んだら、`MAINTENANCE_TOKEN` を Vercel から消して Redeploy する（API は 404 になる）。次に書き戻しや rekey をするときに置き直す
- 書き戻しの UPDATE で、古い平文は DB の死んだ行（dead tuple）として残る。段階 4（リリース B）の後に `VACUUM FULL` で消す（下）
- Neon の PITR（履歴の保持）には、保持の期間が過ぎるまで古い平文が残る（#299 の決定どおり、期限切れを待つ）

### `VACUUM FULL`（リリース B の後に 1 回）

`VACUUM FULL` はテーブルを書き直し、死んだ行を物理的に消す。流している間、そのテーブルは読み書きできない（排他ロック）。どのテーブルも小さいので数秒で終わる見込みだが、利用の少ない時間に流す。

1. リリース B（段階 4）が本番に出て、migrate が済んだのを確かめる（GitHub Actions の `Release` の `Migrate Production DB`）
2. 3 の `status` で、全部の列の `plaintext`・`undecryptable` が 0 なのを確かめる
3. Neon の画面の SQL Editor で、本番のブランチ（production）・データベースを選び、次を 1 文ずつ流す（`VACUUM` はトランザクションの中では流せない。`BEGIN` で囲まず、まとめて流して失敗したら 1 文ずつにする）

   ```sql
   VACUUM (FULL, ANALYZE) users;
   VACUUM (FULL, ANALYZE) groups;
   VACUUM (FULL, ANALYZE) items;
   VACUUM (FULL, ANALYZE) tags;
   VACUUM (FULL, ANALYZE) shopping_lists;
   VACUUM (FULL, ANALYZE) list_items;
   VACUUM (FULL, ANALYZE) passkeys;
   VACUUM (FULL, ANALYZE) sync_operations;
   ```

4. 次で、対象のテーブルの死んだ行が 0 に近いのを確かめる（値は出ない。件数だけ。`VACUUM FULL` だけでは `n_dead_tup` が更新されないことがあるので、上のように `ANALYZE` を付けて流す）

   ```sql
   SELECT relname, n_dead_tup FROM pg_stat_user_tables
   WHERE relname IN ('users','groups','items','tags','shopping_lists','list_items','passkeys','sync_operations');
   ```

- Preview（Neon の develop ブランチ）でも同じように流す（下の「Neon のブランチの後始末」で、本番の `VACUUM FULL` の**後に** Reset from parent するなら要らない）
- `VACUUM FULL` は古い行を消すだけで、値は変えない。アプリのデプロイも要らない

### Neon のブランチの後始末

本番から作ったブランチ（develop ブランチ・調査用のブランチ）は、作った時点の本番の中身を持つ。書き戻しの前に作ったブランチには、古い平文が残っている（生きている行か、死んだ行か、ブランチの履歴に）。

1. Neon の画面の Branches で、本番（production）から作ったブランチの一覧と、それぞれを作った日時を確かめる
2. 要らないブランチ（調査用など）は消す
3. 使い続けるブランチ（develop ブランチ）は、次のどちらかにする
   - 書き戻しの後の本番から作り直す（Neon の画面のそのブランチの「Reset from parent」。ブランチの中身は本番の今の中身になり、そのブランチだけの変更は消える。つないでいる接続文字列は変わらない）
     - **本番の `VACUUM FULL` が済んでから** Reset する。ブランチは親のページをそのまま引き継ぐので、先に Reset すると本番の死んだ行（古い平文）も引き継ぐ。先に Reset してしまったら、そのブランチにも `VACUUM FULL` を流す
     - Reset すると、develop ブランチにしかない migration の記録とデータも消える。Reset の後に開発用の migrate を流し直す（Actions の `Preview` の最新の実行を Re-run する。実行から 30 日を過ぎていたら、次に main に入れたときに当たる）
   - 作り直さないなら、そのブランチにも書き戻し（3 の 3〜5）と `VACUUM FULL` を流す（Preview は 2026-12-21 に書き戻し済み。`VACUUM FULL` は上の手順で流す）
4. Reset from parent をしたブランチは、ブランチの履歴（PITR）にも古い平文を持たなくなるまで、保持の期間を待つ（本番と同じ）
5. 済んだら、この文書の 1 の「今の状況」の表を直す

- `MAINTENANCE_TOKEN` は、後始末が済んだら上のとおり消す
- Vercel に残っている `FIELD_ENCRYPTION_WRITE` は、段階 4 のコードは見ない。段階 1〜3 のデプロイに戻すことがなくなったら（リリース B が落ち着いたら）、Production と Preview から消す（戻し先のリリース A のコードは、これがないと平文で書くため。消しただけでは動いているデプロイは変わらない）

## 8. 認証の記録の暗号化（#306）の書き戻し

対象の列（`encrypt`・`rekey`・`status` に自動で入る）:

| 表 | 列 | 平文の行 |
|----|----|---------|
| `auth_sessions` | `ip_address`・`user_agent` | リリース A の前の行にある |
| `auth_verifications` | `value` | 同じ（数分で期限が切れる） |
| `otp_events` | `ip` | 同じ（30 日で消える） |
| `login_events` | `ip`・`user_agent` | なし（新しい表） |
| `auth_record_views` | `ip`・`reason` | なし（新しい表） |
| `email_changes` | `ip` | なし（新しい表。#462） |

`auth_verifications.identifier`・`otp_events.ip_hash`・`rate_limits.key` は暗号文ではなく HMAC なので、`status` には出ない。

リリース A は #306 の段階 1〜3、リリース B は段階 4。次の順番で流す。

### 8.1 リリース A の直前: 暗号文の形の行を消す

User-Agent は利用者が決められる文字列なので、暗号文の形の平文が入っていることがありうる。A の後はその行を復号できず、その本人の要求が 500 になるので、A を出す直前に消す（消えた人は、ログインし直しになる）。

> **リリース A は 2026-12-22 に本番へ出た。この節の `DELETE` は、もう流さない**（記録として残してある）。
>
> **A が出た後は、絶対に流さない。** A の後は正しい行もすべてこの形になるので、`DELETE` が正しい暗号文の行まで消し、**全員がログアウトになる**。A を出した後で前の版に戻していても、同じ理由で流さない。A のコードは develop に入った時点で Preview で動いているので、Preview（Neon の develop ブランチ）でも流さない。

1. A を一度も出していないのを確かめる。Vercel の画面で Production の今のデプロイがリリース A より前なのを見て、Neon の SQL Editor（本番のブランチ）で次の 2 つがどちらも 0 なのを見る（A のコードだけが書く行。**1 件でもあれば A がもう動いているので、ここで止める**）

   ```sql
   SELECT (SELECT count(*) FROM login_events) AS login_events,
          (SELECT count(*) FROM otp_events WHERE ip_hash IS NOT NULL) AS hashed_otp_events;
   ```

2. 同じ画面で、**先に件数を見る**

   ```sql
   SELECT count(*) FROM auth_sessions
   WHERE ip_address ~ '^s1\.[1-9][0-9]*\.[A-Za-z0-9_-]{38,}$'
      OR user_agent ~ '^s1\.[1-9][0-9]*\.[A-Za-z0-9_-]{38,}$';
   ```

3. ふつうは 0 件で、何もしない。1〜数件なら、同じ条件で消す。**それより多ければ、A がもう出ている見込みなので、消さずに止める**（`NOT EXISTS` は、A が動いた跡があれば 1 件も消さないための止め。外さない）

   ```sql
   DELETE FROM auth_sessions
   WHERE (ip_address ~ '^s1\.[1-9][0-9]*\.[A-Za-z0-9_-]{38,}$'
       OR user_agent ~ '^s1\.[1-9][0-9]*\.[A-Za-z0-9_-]{38,}$')
     AND NOT EXISTS (SELECT 1 FROM login_events)
     AND NOT EXISTS (SELECT 1 FROM otp_events WHERE ip_hash IS NOT NULL);
   ```

4. 続けてリリース A を出す（migration は、この手順の前に `migrate-production.yml` で当てておく。当時の手順。今の出し方は `release.md`）

### 8.2 リリース A の後: 24 時間以上待ってから書き戻す

> **A の後 24 時間たつまで、`encrypt` を流さない。** `encrypt` は、A の前の行（`ip_hash` のない行）の平文の IP も暗号化する。早く流すと、その行を IP で引けなくなり、**IP ごとの上限とロックから外れる**。
>
> 例外: 下の 1 の行に `kind = 'locked'` がなく、全部で数件だけなら、待たずに流してよい（解けるロックがなく、上限の数え直しも数件で済む）。

1. 24 時間以内の、`ip_hash` のない行が 0 件（結果が 0 行）なのを確かめる（0 でなければ待つ。A から前の版に戻した時間があれば、もう一度 A を出してから 24 時間待つ）

   ```sql
   SELECT kind, count(*) FROM otp_events
   WHERE ip_hash IS NULL AND created_at > (now() AT TIME ZONE 'UTC') - interval '24 hours'
   GROUP BY kind;
   ```

2. 残りが 0 になるまで流し、`status` で、上の表の列の `plaintext` と `undecryptable` が 0 なのを確かめる（`MAINTENANCE_TOKEN` の置き方は 2、片付けは 7）

   ```bash
   bash scripts/encryption-maintenance.sh <url> encrypt
   bash scripts/encryption-maintenance.sh <url> status
   ```

3. 平文の IP の入った回数制限の行が 0 件なのを確かめる（A の後に、だれかが認証の API を呼べば自然に消える）

   ```sql
   SELECT count(*) FROM rate_limits WHERE key LIKE '%|%';
   ```

4. Preview でも 1〜3 を流す（合言葉の渡し方は 3 の 6）。**省いてもよい**。テスト用のデータだけで、残った平文はリリース B の migration が片付ける（セッションの IP と User-Agent は消してログインは続き、検証の行は使えなくなる）。`otp_events.ip` の平文は残るが、アプリは読まず、30 日で消える

`undecryptable` が 0 でなければ、リリース B に進まず原因を調べる（3 の「書き戻しの振る舞い」）。

### 8.3 リリース B の後: `VACUUM FULL`

リリース B のコードは、平文の値を読むとエラーにする。書き戻しのもれは、B の migration（0013）が先に片付ける。**この migration を当てた時点から、リリース A より前のコードには戻せない**（`docs/operations/rollback.md` の 1.5）。

7 の「`VACUUM FULL`」と同じ手順で、次を 1 文ずつ流す。

```sql
VACUUM (FULL, ANALYZE) auth_sessions;
VACUUM (FULL, ANALYZE) otp_events;
VACUUM (FULL, ANALYZE) auth_verifications;
VACUUM (FULL, ANALYZE) rate_limits;
VACUUM (FULL, ANALYZE) users;
```

```sql
SELECT relname, n_dead_tup FROM pg_stat_user_tables
WHERE relname IN ('auth_sessions','otp_events','auth_verifications','rate_limits','users');
```

Neon の PITR の古い平文は、保持の期間が過ぎるのを待つ。

## 9. グループのデータの暗号化（#300）のスイッチ

グループのデータは、メンバーの端末が、メンバーだけが持つ鍵で暗号化する。サーバーに置く鍵は増えない（上の 1〜7 の鍵は、その外側の列の暗号化に使い続ける）。始めるかどうかだけを、サーバーの環境変数で決める。

| 名前 | 中身 | Vercel での種類 |
|------|------|----------------|
| `E2EE_GROUP_ENCRYPTION` | 小文字の `on` と完全に一致するときだけ、新しいグループを最初から暗号化し、今あるグループの切り替えを始められる。ほかの値と、ないときは off | 秘密ではない |

- サーバーが実行のときに読む。ビルドには入らないが、値を変えたら Redeploy が要る
- `ON` や前後に空白のある `on` では始まらない（一度始まると平文に戻せないため）。`on`・`off`・空のほかの値なら、サーバーの起動時のログに `[env] スイッチの値が正しくありません` と変数の名前が出る（値は出ない）
- off にしても、切り替わったグループと、切り替えの途中のグループは止まらない。平文に戻す道もない（`rollback.md` の 1.7）
- E2E では、`on` にした別のサーバー（`playwright.config.ts` の `group-e2ee`）で確かめる。ほかの E2E のサーバーは off のまま

### 9.1 本番で on にする前に満たす条件

本番は 2026-12-26 に `on` にし、グループの切り替えも済んだ。この節は、別の環境で入れるときのために残す。

**1 つでも切り替わると、リリース B より前には戻せない。** 次を全部確かめ、ユーザーの確認を取ってから入れる。

1. #300 のリリース A の migration が本番に当たり、リリース B のデプロイが本番で動いている（スイッチは off のまま出す）
2. リリース B が落ち着いていて、B より前に戻す見込みがない
3. Preview で `on` にして、2 人の利用者で、切り替え・メールの招待と承認・QR コード・鍵の渡し直し・メンバーを外す・グループの削除を確かめた（Android のアプリのカメラで QR コードを読むことも）
4. 保守用の API の `status`（3 の手順）で、`e2ee.groups` の `switching`・`encrypted`・`rotationNeeded` が 0 なのを見て、`plain` の数を控えた

全員の準備がそろっていなくても `on` にしてよい。そろっていないグループは平文のまま使え、グループの画面に、準備がまだの人の名前が出る。

### 9.2 入れ方

1. Production に `E2EE_GROUP_ENCRYPTION` = `on` を足し、今の本番のデプロイを Redeploy する（2 の置き方。`--sensitive` は要らない）
2. グループの画面で、準備がまだの人の名前が出るか、切り替わって 8 文字のコードが消えたのを確かめる
3. `status` の `e2ee.groups` を見る。メンバー全員がアプリを開いたグループから、`plain` が減り、`switching` を経て `encrypted` に移る。`switching` のまま残るグループは、メンバーのだれかがアプリを開くと続きが進む
4. `plain` と `switching` が 0 になったら、`groups`・`items`・`tags`・`shopping_lists`・`list_items`・`sync_operations` に `VACUUM FULL` を流す（7 の手順）。死んだ行に残る、端末で暗号化する前の値を消すため

### 9.3 切り方

`off` にして Redeploy する。効き目と、戻せるデプロイの範囲は `rollback.md` の 1.7。

## 10. プッシュ通知の鍵（VAPID。#376）

`VAPID_PUBLIC_KEY`（65 バイト）と `VAPID_PRIVATE_KEY`（32 バイト）は、配信元に「このアプリが送った」と示す鍵の組で、どちらも base64url。公開鍵はブラウザに渡すので秘密ではない。秘密鍵は Sensitive にする。

- **Production と Preview は、必ず別の組にする。** 列の暗号化の鍵（1）とは逆。Preview の DB は本番から作るので、同じ鍵だと、設定を誤ったときに Preview から本番の端末へ送れてしまう
- 2 つともないか、片方だけ・形が違う・組が合わないときは、プッシュだけが使えない。サイトは止まらず、設定に「通知」が出ない。2 つともないときのほかは、ログに鍵が正しくないと出る（値は出ない）

### 10.1 作り方と置き方

値を画面・シェルの履歴・リポジトリに残さないよう、一時のフォルダのファイルに書き、そこから渡す。**Production と Preview で 1 回ずつ、始めから流す。**

1. リポジトリのフォルダ（`npx vercel link` 済み）で、鍵の組を作る。出力は「組を作りました」だけ

   ```bash
   umask 077 && VAPID_DIR=$(mktemp -d) && node -e '
   const { createECDH } = require("node:crypto"), { writeFileSync } = require("node:fs")
   const pair = createECDH("prime256v1")
   do pair.generateKeys(); while (pair.getPrivateKey().length !== 32)
   writeFileSync(process.argv[1] + "/public", pair.getPublicKey("base64url"))
   writeFileSync(process.argv[1] + "/private", pair.getPrivateKey("base64url"))
   console.log("組を作りました")
   ' "$VAPID_DIR"
   ```

2. 置く。Production は、ファイルから渡す

   ```bash
   npx vercel env add VAPID_PUBLIC_KEY production < "$VAPID_DIR/public"
   npx vercel env add VAPID_PRIVATE_KEY production --sensitive < "$VAPID_DIR/private"
   ```

   Preview は、ファイルから渡すと「Git branch?」の問いで止まる（2）ので、クリップボードから貼り付ける。1 行ずつ流し、「Git branch?」は空のまま Enter

   ```bash
   pbcopy < "$VAPID_DIR/public" && npx vercel env add VAPID_PUBLIC_KEY preview
   pbcopy < "$VAPID_DIR/private" && npx vercel env add VAPID_PRIVATE_KEY preview --sensitive
   ```

3. 名前だけを確かめ、一時のファイルとクリップボードを消す

   ```bash
   npx vercel env ls | grep VAPID
   rm "$VAPID_DIR/public" "$VAPID_DIR/private" && rmdir "$VAPID_DIR" && pbcopy < /dev/null
   ```

4. その環境の最新のデプロイを Redeploy する。ログインして設定に「通知」が出れば、組は合っている

控えは要らない。なくしたら、新しい組に替える。

### 10.2 替えるとき・止めるとき

- 替える（秘密鍵が漏れたときも）: 2 つを `npx vercel env rm` で消し、10.1 を流し直す。前の鍵で購読した端末には届かなくなり、それぞれの端末が次にアプリを開いたときに、自動で購読し直して届くようになる。前の購読の登録が残るのが気になるなら `DELETE FROM push_subscriptions;` を流す
- 止める: `rollback.md` の 1.10

## 11. 外部のエージェント（MCP。#304・#428）のスイッチと、乗っ取りの後の手順

設定で発行したトークンを持つエージェントが、`/api/mcp` から個人の商品を見られる。「追加と変更」の許可があれば、商品の追加・更新と、買い物リストの作成もできる。「削除」の許可があれば、商品を消せる（元に戻せない）。サーバーには、トークンの証しの値の SHA-256 と、トークンから導いた鍵で包んだ個人のデータの鍵だけを置く（`mcp_tokens`）。トークンが届いた要求の間だけ、サーバーが鍵を開く。設計は `openspec/changes/archive/2026-12-26-304-mcp-server/`。

「グループの商品も」の許可があれば、オーナーがオンにし、今いるメンバーの全員が許可したグループの商品も扱える（消せるのは、オーナーが「商品の削除も許す」をオンにしたグループだけ）。このときは、開いた個人の鍵で、本人あての包みから、そのグループの鍵も要求の間だけ開く。**グループのための鍵や環境変数は増えない。** 設定と許可はサーバーの記録で、暗号で守られてはいない。設計は `openspec/changes/archive/2026-12-31-428-group-mcp/`。

| 名前 | 中身 | Vercel での種類 |
|------|------|----------------|
| `MCP_SERVER` | 小文字の `on` と完全に一致するときだけ、発行と `/api/mcp` が動き、グループの設定のオン・許可・「商品の削除も許す」のオンができる（止める操作は off でもできる）。ほかの値と、ないときは off | 秘密ではない |

- 置き方は 2。値を変えたら Redeploy が要る。`on`・`off`・空のほかの値なら、9 と同じログが出る
- トークンは発行した環境だけで使える。本番のトークンは Preview では使えない
- 止め方と、off の間にできることは `rollback.md` の 1.11
- E2E では、9 と同じ別のサーバー（`group-e2ee`）で `on` にする

### 11.1 サーバーが乗っ取られた・トークンと DB と鍵がそろって漏れたとき

動いているサーバーを乗っ取られると、その間に MCP を使った人の個人のデータの鍵を盗まれる。**トークンを取り消すだけでは足りない。** その鍵で、本人のグループの鍵も開ける（外部のエージェントを許可していないグループも含む）ため、本人の鍵を作り直してから、グループの鍵を入れ替える。**順番を変えない。** 先にグループの鍵を入れ替えると、新しい鍵が、盗まれた公開鍵の組あてに包まれて、また読まれる。

SQL は Neon の SQL Editor で、本番のブランチを選んで流す。時刻の列は UTC。

**1. 道をふさぐ**

`MCP_SERVER` を `off` にして Redeploy し（`rollback.md` の 1.11）、入られた道をふさぐ。**4 が終わるまで off のままにする。**

**2. 対象の人を控える**

作り直しや取り消しで `mcp_tokens` の行が消えるので、**ほかのことをする前に**控える。`'2026-01-01 00:00'` は、乗っ取りが始まった時刻（UTC）に替える。

```sql
SELECT k.user_id, k.generation,
       (SELECT max(t.last_used_at) FROM mcp_tokens t
        WHERE t.user_id = k.user_id AND t.environment = 'production') AS last_used_at,
       (SELECT max(n.created_at) FROM notifications n
        WHERE n.user_id = k.user_id AND n.kind = 'reset_executed') AS last_reset_at
FROM e2ee_key_sets k
WHERE EXISTS (
        SELECT 1 FROM mcp_tokens t
        WHERE t.user_id = k.user_id AND t.environment = 'production'
          -- 最後に使った日時は、間を空けて書くので、1 時間早くから見る
          AND t.last_used_at >= timestamp '2026-01-01 00:00' - interval '1 hour')
   OR EXISTS (
        -- 取り消して行が消えたトークンは、お知らせ（90 日残る）から拾う
        SELECT 1 FROM notifications n
        WHERE n.user_id = k.user_id AND n.kind IN ('mcp_token_created', 'mcp_token_revoked'))
ORDER BY k.user_id;
```

- 2 つ目の条件は広めに拾う。`last_used_at` が空の人は、使ったか分からない。使っていないと言い切れなければ、対象に入れる
- `last_reset_at` が、入られた道をふさいだ後（1 が済んだ後）の人は、もう作り直しが済んでいる。4 の `VALUES` には、1 つ小さい `generation` を書く
- お知らせは 90 日で消える。90 日より前に発行し、これを流す前に自分で作り直した人は出てこないので、乗っ取りに気づくまでが長かったときは、`e2ee_key_sets.generation` が 2 以上の人にも確かめる
- 出た `user_id` と `generation`（今の鍵の世代）を控える。個人の情報なので、Issue やリポジトリに書かない

**3. 対象の人に、鍵の作り直しを頼む**

設定の「暗号化」の「個人のデータを消して作り直す」を頼む。個人のデータの鍵を替える道は、今はこれしかない。公開鍵の組もここで替わり、残っているトークンも全部消える。

- **申し込んだだけでは作り直されない。** 申し込みの 7 日後から 14 日後までの間に、本人が設定をもう一度開いて実行する。過ぎると申し込みは無効になり、申し込み直しになる。頼むときにそう伝え、**7 日後にもう一度知らせる**
- 作り直すまでは盗まれた鍵が使えるので、対象の人とそのグループのメンバーに、大事なことを新しく書かないよう伝える
- 急ぐときと、作り直さない人がいるときは、その人をグループから外してもらう。外すと、残りのメンバーで鍵の入れ替えが始まる（外した人は、作り直した後に招待し直す）。ただし、残りのメンバーにほかの対象の人がいれば、その人の作り直しの後に 4 も要る

**4. グループの鍵の入れ替えの印を付ける**

対象の人が入っている暗号化したグループに、入れ替えの印（`rotation_needed_at`）を付ける。残りのメンバーの端末が、次の同期で新しい鍵に替える。

- **同じグループの対象の人が、全員作り直してから**付ける。下の SQL は、1 人でも済んでいないグループと、鍵を持つメンバーが 1 人もいないグループ（印を付けると戻せない）を飛ばす
- 平文のグループには付けない（書き込みが断られたまま戻らなくなる）。これも下の SQL が除く
- 印を付けてから、鍵を持つメンバーの端末が入れ替えるまで、そのグループへの書き込みは断られる。先にメンバーに知らせ、鍵を持つ人にアプリを開いてもらう

先に確かめる。`VALUES` に、2 で控えた人を全員書く（3 で作り直す前の `generation`）。

```sql
WITH affected(user_id, generation) AS (
  VALUES ('利用者の ID 1', 1), ('利用者の ID 2', 1)
)
SELECT g.id, g.rotation_needed_at,
       count(*) FILTER (WHERE k.generation IS NULL OR k.generation <= a.generation) AS not_reset_yet,
       (SELECT count(*) FROM e2ee_group_key_wraps w
        JOIN group_members h ON h.group_id = g.id AND h.user_id = w.user_id
        WHERE w.key_id = g.current_key_id AND w.self_wrapped IS NOT NULL) AS key_holders
FROM groups g
JOIN group_members m ON m.group_id = g.id
JOIN affected a ON a.user_id = m.user_id
LEFT JOIN e2ee_key_sets k ON k.user_id = a.user_id
WHERE g.encryption_started_at IS NOT NULL AND g.current_key_id IS NOT NULL
GROUP BY g.id
ORDER BY g.id;
```

`not_reset_yet` が 0 で、`key_holders` が 1 以上のグループが、付けてよいグループ。`rotation_needed_at` が入っているグループは、もう入れ替えを待っている。`not_reset_yet` が 0 にならないときは、3 の実行を忘れているか、申し込みが期限切れになっていないかを本人に確かめる。`VALUES` を同じにして流す。

```sql
WITH affected(user_id, generation) AS (
  VALUES ('利用者の ID 1', 1), ('利用者の ID 2', 1)
)
UPDATE groups g
SET rotation_needed_at = now() AT TIME ZONE 'UTC'
WHERE g.encryption_started_at IS NOT NULL
  AND g.current_key_id IS NOT NULL
  AND g.rotation_needed_at IS NULL
  AND EXISTS (
    SELECT 1 FROM group_members m JOIN affected a ON a.user_id = m.user_id
    WHERE m.group_id = g.id)
  AND NOT EXISTS (
    SELECT 1 FROM group_members m JOIN affected a ON a.user_id = m.user_id
    LEFT JOIN e2ee_key_sets k ON k.user_id = a.user_id
    WHERE m.group_id = g.id AND (k.generation IS NULL OR k.generation <= a.generation))
  AND EXISTS (
    SELECT 1 FROM e2ee_group_key_wraps w
    JOIN group_members h ON h.group_id = g.id AND h.user_id = w.user_id
    WHERE w.key_id = g.current_key_id AND w.self_wrapped IS NOT NULL)
RETURNING g.id, g.rotation_needed_at;
```

- 返った ID を控える。**同じグループに 2 回流さない**（入れ替えが済むと印が消えるので、もう一度流すと、もう一度入れ替わる）。まだ作り直していない人がいて飛ばしたグループは、済んだ後に、そのグループの人だけを `VALUES` に書いて流す
- 全部の対象のグループで、確かめの SELECT の `rotation_needed_at` が空に戻れば、入れ替えは済んでいる

**5. 後始末**

- 作り直した人がグループの鍵を持っていなければ、グループの画面から頼み、ほかのメンバーの承認で受け取り直す（鍵の開いた端末で作り直したときは、端末が包み直すので要らない）
- 乗っ取られている間は、グループの設定と許可も書き換えられうる。`on` に戻す前に `rollback.md` の 1.14 の SQL を流し、グループごとにオンにし直して、許可を取り直してもらう
- 全部済んだら `MCP_SERVER` を `on` に戻してよい。使う人は、トークンを発行し直す
- **入れ替えても、それまでに書かれた値は、写しを持つ相手に読まれたまま。** 対象の人とグループのメンバーに、そう伝える

## 12. 個人のデータの端末での暗号化（#299）の確かめと後始末

鍵の仕組みは `docs/design-doc.md` の 5 の「端末での暗号化の鍵」。サーバーに置く鍵は増えないので、1〜6 の手順は変わらない。始めるのを止めるスイッチ `E2EE_START_ENCRYPTION` は `rollback.md` の 1.3。

### 12.1 `status` の見方

`bash scripts/encryption-maintenance.sh <url> status`（`MAINTENANCE_TOKEN` の置き方は 2、片付けは 7）の `e2ee` を見る。件数と人数だけで、値も利用者の ID も出ない。

| 場所 | 意味 |
|------|------|
| `users.noKeys` | 鍵の準備をしていない人（作り直しの途中の人を含む）。ログインすると準備の画面が出る |
| `users.ready` | 鍵を準備したが、暗号化を始めていない人。`E2EE_START_ENCRYPTION=off` の間はここで止まる |
| `users.encrypting` | 移行の途中の人。次にアプリを開いて鍵を開くと続きが進む |
| `users.migrated` | 移行の済んだ人。この人の個人の行には平文を書けない |
| `columns[].plaintext` | 個人の行に残る平文の件数。`noKeys`・`ready`・`encrypting` の人の分 |
| `columns[].encrypted`・`versions` | 個人の鍵の値の件数と、その世代ごとの内訳。2 以上の世代は、作り直した人の分 |
| `columns[].groupEncrypted` | 消えたグループの鍵の値のまま、個人の行に残っている件数（#300） |

- 移行していない人数は `noKeys` + `ready` + `encrypting`
- 平文のグループを消すと、その行が個人の行になり、持ち主は `migrated` から `encrypting` に戻って `plaintext` が増える。その人の端末が次に同期すると減る
- `noKeys`・`ready`・`encrypting` がどれも 0 なのに `plaintext` が残り続けるなら異常。Issue に件数を書いて調べる
- 列ごとの `plaintext`（`e2ee` の外）は、サーバーの列の暗号化（`s1.`）の件数で、別のもの

### 12.2 版 2 の同期を断るリリース（段階 5）の手順

1. 出す前に `status` で、移行していない人数を控える。0 でなくても出してよい。古いアプリの端末は、同期が止まるだけで、未送信の変更は端末に残り、アプリを更新すると送られる
   - 更新は、アプリの「新しいバージョンがあります」の知らせから利用者が行う。同期が断られたこと自体は、画面に出ない。必ず更新させたいときは、`MIN_CLIENT_RELEASE` で強制する（`docs/features/offline-support.md` の「強制更新」）
2. リリースする。DB の migration はない。戻せる範囲は `rollback.md` の 1.12
3. もう一度 `status` を見て、`undecryptable` が 0 のままで、`users.migrated` が減っていないのを確かめる（作り直した人・退会した人・グループを消した人の分は減る）
4. 12.3 の `VACUUM FULL` を流す
5. Neon の develop ブランチを作り直す（7 の「Neon のブランチの後始末」の 3。本番の `VACUUM FULL` の**後に** Reset from parent する）

### 12.3 `VACUUM FULL`

移行で暗号化し直した行の、前の値（サーバーの鍵だけで守られた値）は、死んだ行として DB に残る。これを物理的に消す。**ユーザーが、7 の「`VACUUM FULL`」と同じやり方（Neon の SQL Editor・1 文ずつ）で流す。** 対象の表だけが違う。

```sql
VACUUM (FULL, ANALYZE) items;
VACUUM (FULL, ANALYZE) tags;
VACUUM (FULL, ANALYZE) shopping_lists;
VACUUM (FULL, ANALYZE) list_items;
VACUUM (FULL, ANALYZE) sync_operations;
```

- 流している間、その表は読み書きのどちらも待たされる（`ACCESS EXCLUSIVE` のロック）。同期が止まって見えるので、利用の少ない時間に流す。表を書き直す間は、その表と同じくらいの空き容量も要る
- ほかの長い処理がその表を使っていると、`VACUUM FULL` が待ち、後から来た同期もその後ろで待つ。1 分たっても終わらなければ取り消し、時間をおいて流し直す（取り消しても中身は変わらない）
- 確かめ方は 7 の 4 と同じ（表の名前を上の 5 つにする）
- 移行していない人の行は生きている行なので、これでは消えない。移行が進んだ後に、もう一度流せばよい。グループの切り替え（9.2 の 4）がこれからなら、そちらと 1 回にまとめてもよい
- Neon の PITR には、保持の期間が過ぎるまで前の値が残る（7 と同じく待つ）

## 13. 来なくなった利用者の、暗号化されていない個人のデータを消す（#299 の段階 6）

E2EE に移らないまま使われなくなった利用者の、平文の個人のリスト・商品・タグを、2 回メールで知らせてから消す。決まりは `openspec/changes/archive/2026-12-26-299-personal-e2ee/design-dormant.md`。**消したデータは戻せない**（Neon の PITR の保持の期間の中だけ、`rollback.md` の 1.13 で拾える。**Free プランでは 6 時間**）。

自動では動かない。ユーザーが人数を確かめて、手で流したときだけ動く。

### 13.1 環境変数（Production だけ）

| 名前 | 値 |
|------|----|
| `DORMANT_PERSONAL_DATA_DAYS` | `180`（2026-12-26 にユーザーが決めた）。31〜3650 のほかは、何もしない |
| `DORMANT_PURGE_START` | この仕組みを本番に出した日（`YYYY-MM-DD`、日本時間）。この日より前からは数えない |

- **Preview には置かない。** Preview の DB は本番の写しなので、本番の利用者の行が入っている
- 日数は、アプリの案内・プライバシーの説明・利用規約にも出る。ビルドのときの値なので、**置いたり変えたりしたら再デプロイする**
- **知らせを送り始めたら、日数を短くしない。開始日を早くしない。** 知らせてから 30 日・7 日の猶予は残るが、前のメールで伝えた日より早く消えることがあり、画面と規約に書いた日数とも食い違う
- 止めるときは `DORMANT_PERSONAL_DATA_DAYS` を空にして再デプロイする。知らせも削除も止まる

### 13.2 流し方

`MAINTENANCE_TOKEN` の置き方は 2、片付けは 7。応答は件数だけで、だれのことかもメールアドレスも出ない。

1. `status` の `dormant` を見る

   ```bash
   bash scripts/encryption-maintenance.sh <url> status
   ```

   | 項目 | 意味 |
   |------|------|
   | `enabled` | 期限の設定があるか。`false` なら環境変数が未設定か、読めない |
   | `overdue` | 最後に使ってから期限の日数が過ぎた対象の人数（知らせの猶予の中の人も含む） |
   | `dueWithin30Days` | 30 日以内に期限の日数が過ぎる対象の人数 |
   | `notifyDue` | 今 `dormant-notify` で知らせる人数 |
   | `notified30d`・`notified7d` | 知らせを送ってある人数 |
   | `purgeable` | 今 `dormant-purge` で消える人数 |
   | `failed` | 値を復号できないなどで、判定できなかった人数。この人たちは消さない |

2. `notifyDue` が 1 以上なら、知らせる。1 回に 20 人まで（`LIMIT=1〜100` で変える。送信サービスの 1 日の上限に、ログインのコードの分を残す）

   ```bash
   bash scripts/encryption-maintenance.sh <url> dormant-notify
   ```

   同じ知らせは 2 回送らない。送れなかった人は記録せず、次に流したときにまた送る。30 日前と 7 日前の 2 回分があるので、**週に 1 回ほど流す**。流すのが遅れても、消せる日が後ろにずれるだけで、早く消えることはない

3. `purgeable` が 1 以上なら、その人数を確かめてから消す。人数が `status` のときと違えば、消さずに止まる。**流す直前の時刻を控える**（間違えて消したときに、戻す時刻になる）。**最初は `LIMIT=1` で 1 人だけ流し**、`status` とサーバーのログを見てから続ける

   ```bash
   CONFIRM_PURGEABLE=<status の purgeable> LIMIT=1 bash scripts/encryption-maintenance.sh <url> dormant-purge
   ```

4. 消し終えたら、12.3 の `VACUUM FULL` を流す。消した行の値（サーバーの鍵だけで守られた値）は、流すまで死んだ行として DB に残る。間違いがなかったのを確かめてから流す

- 対象は、移行済みでなく、暗号化されていない個人の行が残っている人だけ。グループのデータ・アカウント・暗号化の鍵の包み・暗号化した値を含む行は消さない
- 知らせの後にログイン・アプリの利用・同期（断られる古い版も含む）・外部のエージェントの利用があった人は対象から外れる。また来なくなったら、30 日前から知らせ直す
- `failed` が 0 でなければ、サーバーのログの `[e2ee]` の行を見る。復号できない値なら `status` の `undecryptable` を先に直す
