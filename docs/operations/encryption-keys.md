# 列の暗号化の鍵と書き戻し（#297）

サーバーの DB の、個人情報が入りうる列（商品・タグ・リストの名前とメモ、グループの名前、ユーザーの名前とメール、パスキーの名前、同期の操作の記録）は、アプリが AES-256-GCM で暗号化して保存する。この文書は、鍵の置き方・既存の値の書き戻し・鍵の入れ替え・後始末の手順をまとめる。設計は `openspec/changes/297-server-field-encryption/design.md`（archive の後は `openspec/changes/archive/` の下）。

## 1. 環境変数

| 名前 | 中身 | Vercel での種類 |
|------|------|----------------|
| `FIELD_ENCRYPTION_KEYS` | `<版>:<base64 の 32 バイト>` をカンマで並べたもの（例: `1:...,2:...`） | Sensitive |
| `FIELD_ENCRYPTION_ACTIVE_KEY` | 書くときに使う版（例: `1`） | 秘密ではない（Sensitive でもよい） |
| `EMAIL_LOOKUP_KEY` | メールの HMAC の鍵（base64 の 32 バイト）。`OTP_EVENT_HMAC_KEY` とは別の値 | Sensitive |
| `FIELD_ENCRYPTION_WRITE` | `on` のときだけ新しく書く値を暗号化する（空・`off` なら平文で書く。読み出しはどちらでも両方に対応） | ふつう |
| `MAINTENANCE_TOKEN` | 保守用の API（`/api/maintenance/encryption`）のトークン。32 文字以上。未設定・短ければ API は 404 になる | Sensitive |

- Sensitive にすると、Vercel の画面と API から値を読み戻せない。値は自分のパスワードマネージャーにも控えておく（なくすと、その鍵で暗号化した値は二度と読めない）
- 鍵の作り方: `FIELD_ENCRYPTION_KEYS` は `echo "1:$(openssl rand -base64 32)"`、`EMAIL_LOOKUP_KEY` は `openssl rand -base64 32`、`MAINTENANCE_TOKEN` は `openssl rand -base64 48 | tr -d '\n'`
- アプリは起動時に鍵を確かめ、形が違う・32 バイトでない・有効な版が一覧にない・同じ版が 2 回ある、のどれかなら止まる。Vercel の Production と Preview では、テスト用・CI 用・開発用の鍵（`src/test/setup.ts` などに書いた値）も断る
- ローカルの開発で鍵が空なら、開発用の鍵を使う。テスト（`npm run test:db`・`npm run test:e2e:local`）はスクリプトがテスト用の鍵を入れる

### Production と Preview は同じ鍵にする

Vercel の `DATABASE_URL` の項目は Production と Preview で共通で、Preview（develop）がつながる Neon の develop ブランチは本番から作られている。鍵を分けると、本番で暗号化した値が Preview で復号できず、移行の間も読み出しがエラーになる。そのため **`FIELD_ENCRYPTION_KEYS`・`FIELD_ENCRYPTION_ACTIVE_KEY`・`EMAIL_LOOKUP_KEY` は Production と Preview で同じ値にする**。Development（`vercel dev` など）とローカルは別の鍵にする。

### 今の状況（2026-12-20）

| 名前 | Production | Preview |
|------|-----------|---------|
| `FIELD_ENCRYPTION_KEYS`・`FIELD_ENCRYPTION_ACTIVE_KEY`・`EMAIL_LOOKUP_KEY` | 置いた | 置いた（Production と同じ値） |
| `FIELD_ENCRYPTION_WRITE` | まだ（＝off） | まだ（＝off） |
| `MAINTENANCE_TOKEN` | まだ | まだ |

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
- 秘密でない値（`FIELD_ENCRYPTION_WRITE=on` など）は `--sensitive` を付けずに足す
- **環境変数を変えただけでは、動いているデプロイには入らない。** Vercel の画面の Deployments で、その環境の最新のデプロイを Redeploy する

## 3. 本番の手順（リリース A の後の書き戻し）

`<url>` は本番のドメイン（`https://...`）。スクリプトはトークンを標準入力から読む（端末に貼り付けるか、`pbpaste |` で渡す）。

1. `MAINTENANCE_TOKEN` を Production と Preview に置く（2 の手順。環境ごとに別の値でよい）。`FIELD_ENCRYPTION_WRITE` は置かない（＝off）
2. リリース A（段階 1〜3）を出す。`users.email_hash` を足す migration があるので、マージの前に `migrate-production.yml` を手動で流す（`.claude/rules/team-operation.md`「DB の変更を含むリリース」）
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
- `encrypt` は `FIELD_ENCRYPTION_WRITE` が off なら断る（409）。off のままだと新しく書く値が平文のままで終わらないため
- 失敗したら API は中身のない 500 を返し、Vercel のログにはエラーの種類とテーブル・列の名前だけが出る（値は出ない）
- `status` の `undecryptable`（暗号文の形だが復号できない）が 0 でないとき: 鍵の版が `FIELD_ENCRYPTION_KEYS` から消えている、別の鍵の環境の DB につないでいる、のどちらかが多い。どちらでもなければ、暗号化の前から「`s1.<数字>.<base64url の 38 文字以上>`」の形の平文が入っていた行の見込み（書き戻しは暗号文と区別できないので、暗号化しない。アプリでも読めない）。件数を Issue に書いて相談する

### 問題が出たとき

- 書き込みの暗号化を止めるには、`FIELD_ENCRYPTION_WRITE` を消して（または `off` にして）Redeploy する。新しく書く値は平文に戻り、すでに暗号文の値もそのまま読める（段階 4 を出すまで）
- コードを戻すとき（Instant Rollback など）は、戻し先が段階 1 より前だと暗号文を読めない（暗号文の文字列がそのまま画面に出る）。段階 1 以降のデプロイに戻す（`docs/operations/rollback.md`）

## 4. ローカルと Preview の書き戻し

ローカルの DB（Docker の postgres）は、ローカルの開発サーバーで書き戻す。

```bash
# .env に MAINTENANCE_TOKEN（32 文字以上）と FIELD_ENCRYPTION_WRITE="on" を入れてから
npm run dev
# 別の端末で（http は localhost と 127.0.0.1 だけ受け付ける）
bash scripts/encryption-maintenance.sh http://localhost:3000 email-hash
bash scripts/encryption-maintenance.sh http://localhost:3000 encrypt
bash scripts/encryption-maintenance.sh http://localhost:3000 status
```

## 5. 本番から作った Neon のブランチを、別の鍵の環境で使わない

本番の値は本番の鍵で暗号化されている。本番から作ったブランチ（develop ブランチ・調査用のブランチ）を、別の鍵の環境（ローカル・Development・新しく作る環境）につなぐと、暗号文を復号できず、移行の間も読み出しがエラーになる。つなぐなら、その環境に本番と同じ鍵を置く（鍵がその環境に広がることになるので、必要なときだけにする）か、ブランチを本番からではなく空から作る。

## 6. 鍵の入れ替え（版を上げる）

1. 新しい鍵を作り、`FIELD_ENCRYPTION_KEYS` に `<新しい版>:<鍵>` を足す（古い鍵は残す。例: `1:...,2:...`）。Production と Preview の値を変えて Redeploy
2. `FIELD_ENCRYPTION_ACTIVE_KEY` を新しい版にして Redeploy。新しく書く値は新しい版になる
3. `bash scripts/encryption-maintenance.sh <url> rekey` を流し、`status` の `versions` に古い版が残っていないのを確かめる
4. `FIELD_ENCRYPTION_KEYS` から古い鍵を消して Redeploy

- 1 と 2 を分けるのは、デプロイの途中で古いインスタンスが新しい版の値を読めないことがないようにするため
- 古い鍵が漏れたときも同じ手順にする。ただし、古い鍵で暗号化したバックアップ（Neon の PITR）は、保存期間が過ぎるまで読める
- `EMAIL_LOOKUP_KEY` は入れ替えを予定しない（入れ替えるには、新旧の鍵で引くコードと `email_hash` の計算し直しが別に要る）

## 7. 後始末

- 書き戻しが Production と Preview で済んだら、`MAINTENANCE_TOKEN` を Vercel から消して Redeploy する（API は 404 になる）。次に書き戻しや rekey をするときに置き直す
- 書き戻しの UPDATE で、古い平文は DB の死んだ行（dead tuple）として残る。段階 4（リリース B）の後に `VACUUM FULL` で消す（手順は段階 4 でここに足す）
- Neon の PITR（履歴の保持）には、保持の期間が過ぎるまで古い平文が残る
