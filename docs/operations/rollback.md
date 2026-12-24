# 本番で問題が起きたときの戻し方

本番 (main のデプロイ) で不具合が出たときの手順。基本は **コードだけを先に戻し、DB は戻さない**。

## 0. まず決めること

| 症状 | 戻すもの | 節 |
|------|----------|----|
| 新しいコードで画面・API が壊れた | コード | 1 |
| 個人のデータの暗号化 (#299) で問題が出た | 環境変数 `E2EE_START_ENCRYPTION` | 1.3 |
| グループの暗号化 (#300) で問題が出た | 環境変数 `E2EE_GROUP_ENCRYPTION` | 1.7 |
| データが壊れた・消えた (誤った migration、誤った更新) | DB (最後の手段) | 2 |
| 退会 (#360) で問題が出た (消えてはいけないデータが消える、など) | コード | 1.8 |
| お知らせ (#376) で問題が出た | コード | 1.9 |
| 回数の制限 (429) で、ふつうの利用者が止められている | Upstash の設定 | 3 |

## 1. コードを戻す

### 1.1 Vercel の Instant Rollback (すぐ戻す)

1. Vercel Dashboard > Project > Deployments を開き、Environment を Production に絞る
2. 問題の前の本番デプロイ (Ready のもの) の「…」メニューから **Promote** (または Instant Rollback) を選び、確かめて実行する
   - ビルドし直さないので、数秒で本番のドメインがそのデプロイに切り替わる
   - Hobby プランでは、戻せるのは直前の本番デプロイだけ
3. 本番の URL で、問題が消えたことを確かめる

注意:

- Rollback のあと、Vercel は新しい本番デプロイを本番のドメインに自動で割り当てなくなる。1.2 で直したコードが main に入ったら、プロジェクトの Overview の production のタイルの Manage から、そのデプロイを Promote する (これで自動の割り当ても戻る)
- 戻した先のデプロイは、そのデプロイのときの環境変数で動く。環境変数を変えて効かせたいときは 3 の手順で再デプロイする。Rollback 中は、再デプロイでできたデプロイも本番に自動では出ないので、Promote する
- 戻した先のコードは、今の DB で動く必要がある。migration は、1.5 と 1.6 の例外を除いて expand (足すだけ) なので、古いコードは新しい列・テーブルを無視してそのまま動く (`.claude/rules/team-operation.md` の「DB の変更を含むリリース」)

- **個人のデータの暗号化 (#299 の段階 3、リリース C) が本番に出た後は、それより前のデプロイに戻さない。** 1.3 の手順にする
- **端末の DB の暗号化 (#299 の段階 4、リリース D) が本番に出た後は、リリース C にも戻さない。** 1.4 の手順にする
- **認証の記録の暗号化 (#306) のリリース B の migration (0013) を本番に当てた後は、#306 のリリース A より前のデプロイに戻さない。** B のコードが出る前でも同じ。1.5 を見る
- **Auth.js の表を消す migration (0014、#61) を本番に当てた後は、Auth.js (Google ログイン) のデプロイに戻さない。** 1.6 を見る
- **グループの暗号化 (#300) で、グループが 1 つでも切り替わった後は、#300 のリリース B より前のデプロイに戻さない。** 1.7 の手順にする
- **退会 (#360) が本番に出た後は、出る前のデプロイにも戻せる。ただし、もう一度出す前に、申し込みの期限を延ばす。** 1.8 の手順にする

### 1.2 main を revert して揃える

Rollback は一時しのぎ。main のコードと本番を揃えるため、問題のコミットを revert する。

1. develop から `fix/revert-<対象>` を切り、問題のコミットを `git revert` する (main への直接 push はしない。問題のコミットが merge commit なら `git revert -m 1 <sha>`)
   - **戻すのはアプリのコードだけ。DB の定義 (`src/infrastructure/db/drizzle/schema.ts`) と `src/infrastructure/db/drizzle/migrations/` の全部 (SQL・`meta/_journal.json`・`meta/*_snapshot.json`) は revert に含めない** (`git revert --no-commit` のあと、これらを `git checkout HEAD -- <path>` で戻してからコミットする)。本番の DB には当たったままなので、ファイルを戻すと DB と記録がずれる。schema.ts だけが古くなると、次の `npm run db:generate` で DROP の migration ができ、別のリリースに紛れて本番のデータを消す。列やテーブルを消したいときは、別のリリースで contract として扱う
2. develop 向けの PR → develop → main のリリースの PR (merge commit) の順で取り込む
3. main への push で、前に CI が成功した main の commit からマイグレーションの変更があれば、CI の `Migrate Production DB` が **承認待ち** になる (production 環境の Required reviewers)。Actions の画面で承認する。変更が無ければ `migrate` job は skipped になり、承認は要らない
4. main のデプロイが Ready になったら、1.1 の注意のとおり Promote する

### 1.3 個人のデータの暗号化 (リリース C) の後の戻し方

リリース C のコードは、個人のリスト・商品・タグの名前とメモを端末で暗号化してから送る (#299)。**リリース C が本番に出た後は、Instant Rollback でも revert でも、段階 2 (リリース B) 以前のコードに戻さない。** 暗号化を始めた利用者 (`e2ee_key_sets.encryption_started_at` がある人) は、古いコードの同期 (版 2) が `CLIENT_TOO_OLD` で断られ続け、更新しても直らない。1.1 の 2 の前に、戻す先がリリース C 以降かを確かめる。

問題が出たら、新しく暗号化を始める人だけを止めて、段階 3 のコードを直して出す。

1. Vercel Dashboard > Project > Settings > Environment Variables で、Production に `E2EE_START_ENCRYPTION` = `off` を足す
   - 始めてよいのは、変数がない (空) か `on` のときだけ。`off` のほか、書き間違いなどの知らない値でも止まる (前後の空白と大文字小文字は無視する)。知らない値なら、サーバーの起動時のログに `[env] スイッチの値が正しくありません` と変数の名前が出る
2. Deployments で今の本番デプロイを **Redeploy** する (環境変数の変更は、新しいデプロイにしか効かない)
3. 効き目を確かめる
   - まだ始めていない利用者: `e2ee.startEncryption` が断られ、今までどおり平文で同期する。鍵の準備の画面は出る
   - もう始めた利用者と移行済みの利用者: 変わらず、暗号化したまま同期を続ける (止めると平文に戻せず、同期できなくなるため)
   - 止めている間に個人のデータを作り直した利用者: 始めていない扱いに戻るので、端末に残した写しの書き戻しは、変数を消すまで進まない (写しは端末に残る)
4. 段階 3 のコードを直し、ふつうの手順でリリースする
5. 直ったら `E2EE_START_ENCRYPTION` を消して再デプロイする。始めていなかった利用者は、次に鍵が開いたときに暗号化を始める

リリース C のデプロイどうしなら、1.1 の Instant Rollback で戻してよい。リリース D が出た後は 1.4 を見る。

### 1.4 端末の DB の暗号化 (リリース D) の後の戻し方

リリース D のコードは、個人の行の名前とメモを、端末の IndexedDB にも `e1.` の形で入れる (#299)。**リリース D が本番に出た後は、Instant Rollback でも revert でも、リリース C 以前のコードに戻さない。** リリース C のコードは新しい端末の DB も開けてしまい、`e1.` の値を平文として画面に出す。その値をほかの行に写すと (商品をリストに入れるなど)、写した先では解けなくなる。

問題が出たら、リリース D のコードを直して、ふつうの手順で出す。リリース D 以降のデプロイどうしなら、1.1 の Instant Rollback で戻してよい。

誤ってリリース C に戻してしまったら、すぐにリリース D 以降のデプロイを Promote し直す。端末に残った平文は、鍵が開いている次の同期で `e1.` に書き換わる。写しで解けなくなった値は、元の商品から入れ直す。

### 1.5 認証の記録の暗号化 (#306) のリリース B の後の戻し方

リリース B の migration (0013) は `otp_events.ip_hash` を NOT NULL にする。リリース A より前のコードはこの列を書かないので、**migration を当てた時点から (`migrate-production.yml` で先に当て、B のコードがまだ出ていない間も)、A より前に戻すと、コードの送信が失敗し、メールのコードでログインできなくなる**。

- 戻してよいのは、リリース A 以降のデプロイだけ。B から A への Instant Rollback は、そのままできる (データの直しは要らない)
- 1.1 の 2 の前に、戻す先のデプロイの commit に `src/infrastructure/db/drizzle/migrations/0011_306_auth_pii_expand.sql` があるのを確かめる。なければ A より前
- migration が消した値 (以前のプロフィール画像の URL と、書き戻しのもれの平文の IP・User-Agent) は戻らない。どちらもアプリは使わない

### 1.6 Auth.js の表を消した (#61) 後の戻し方

migration 0014 は、Auth.js の表 `accounts`・`sessions`・`verification_tokens` を消す。Auth.js (Google ログイン) のデプロイはこの表を使うので、**当てた後に戻すと、ログインできなくなる**。

- 戻してよい範囲は、この migration の前と変わらない。Auth.js のデプロイは、どれも #299 のリリース C と #306 のリリース A より前なので、1.3〜1.5 ですでに戻せない
- Better Auth のデプロイはこの表を読み書きしないので、この migration のために戻せなくなるものはない
- 消した行 (前の Google ログインの連携とトークン) は戻らない。アプリは使わない

### 1.7 グループの暗号化 (#300) のリリース B の後の戻し方

リリース B は、グループのデータを端末で暗号化するアプリ (同期の版 4、端末の DB の版 13)。暗号化を始めるかどうかは、サーバーの環境変数 `E2EE_GROUP_ENCRYPTION` で決まる (小文字の `on` と完全に一致するときだけ始める。ほかの値と、ないときは off)。入れ方と、入れる前に満たす条件は `encryption-keys.md` の 9。

**リリース B より前に戻せるのは、`on` にする前だけ。** 正確には、切り替わったグループ (`groups.encryption_started_at` が入ったグループ) が 1 つもなく、これまでにもなかったとき。1.1 の 2 の前に、Neon の SQL Editor (本番のブランチ) で次の 2 つがどちらも 0 なのを確かめる (グループを消した後も、メンバーの個人の行に暗号化した値が残るので、2 つ目も見る)。

```sql
SELECT (SELECT count(*) FROM groups WHERE encryption_started_at IS NOT NULL) AS encrypted_groups,
       (SELECT count(*) FROM e2ee_key_sets WHERE group_encrypted_at IS NOT NULL) AS members;
```

| 状況 | 戻してよい先 |
|------|------------|
| どちらも 0 | リリース A まで。端末の DB は版 13 に上がっているが、前の版のアプリでも開けて、表も中身も同じなので、そのまま使える (もう一度 B を出したときも、そのまま使える) |
| どちらかが 1 以上 | リリース B 以降だけ |

切り替わった後に B より前へ戻すと、次のことが起きる。

- 暗号化したグループのメンバーは、同期の版 3 が `CLIENT_TOO_OLD` で断られ、更新しても直らない (個人のデータの同期も止まる)
- 前の版のアプリは版 13 の DB も開けてしまい、グループの名前や商品を `e1.g` で始まる値のまま画面に出す。その値をほかの行に写すと、写した先では解けなくなる

問題が出たら、新しく暗号化を始めるのを止めて、リリース B のコードを直して出す。

1. Vercel Dashboard > Project > Settings > Environment Variables で、Production の `E2EE_GROUP_ENCRYPTION` を `off` にする (消してもよい)
2. Deployments で今の本番デプロイを **Redeploy** する (環境変数の変更は、新しいデプロイにしか効かない)
3. 効き目を確かめる
   - 平文のグループ: 切り替わらず、今までどおり使える。準備がまだの人の表示は出ない
   - 新しく作るグループ: 平文で作られ、8 文字のコードで招待する
   - 切り替えの途中のグループ: 止まらず、メンバーの端末が最後まで続ける (途中で止めると、平文と暗号化した値が混ざったまま残るため)
   - 切り替わったグループ: 変わらず、暗号化したまま使える。招待・承認・鍵の渡し直し・退出の後の鍵の入れ替えも動く。平文に戻す道はない
4. コードを直し、ふつうの手順でリリースする
5. 直ったら `on` に戻して再デプロイする。残っていた平文のグループは、メンバーの端末が次に確かめたとき (アプリを開いたままなら最大 10 分後) に切り替わる

誤って B より前に戻してしまったら、すぐにリリース B 以降のデプロイを Promote し直す。端末に残っていた変更は、更新した後の同期で送られる。

リリース B のデプロイどうしなら、1.1 の Instant Rollback で戻してよい。ただし、戻した先はそのデプロイのときの環境変数で動く。`on` にする前のデプロイに戻すとスイッチも off に戻り、`off` にする前のデプロイに戻すと `on` に戻るので、戻した後に 3 を確かめる。

### 1.8 退会 (#360) の後の戻し方

退会は、申し込みから 7 日後以降に、ログインと `sync.pull` のついでに実行する。申し込みは `account_deletions` の行で、期限は `execute_after`。

**誤って消えている・消えそうなときは、最初に期限を延ばして、次の実行を止める。** コードを戻さなくても、どのデプロイが動いていてもすぐ効く。Neon の SQL Editor (本番のブランチ) で流す。

```sql
-- 期限が 8 日より近い申し込みだけを、8 日後に延ばす (時刻の列は UTC)
UPDATE account_deletions
SET execute_after = (now() AT TIME ZONE 'UTC') + interval '8 days'
WHERE execute_after < (now() AT TIME ZONE 'UTC') + interval '8 days';

-- 確かめる: 0 になる
SELECT count(*) FROM account_deletions
WHERE execute_after < (now() AT TIME ZONE 'UTC') + interval '7 days';
```

- 直すのに 7 日より長くかかるときは、期限が来る前にもう一度流す
- **実行の済んだ退会は、コードを戻しても戻らない。** 戻すには DB を戻すしかない。Free プランでは 6 時間を過ぎると戻せないので、上の SQL を流したら、すぐに 2.2 に進む (退会の申し込みの期限を延ばしてから戻す手順がある)

コードは、退会の出る前のデプロイにも戻せる (migration 0016・0017 は expand)。ただし、1.1 で戻せるのは直前の本番デプロイだけなので、退会の後に別のリリースを出していたら 1.2 の revert で外す。戻している間は、次のようになる。

- 申し込みの行は残ったまま、実行されない (期限を過ぎても消えない)
- 上の知らせも取り消しの画面もないので、**申し込んだ人は取り消せない**

そのため、**退会のコードをもう一度出す前に、上の SQL をもう一度流す**。流さないと、取り消す機会のないまま、出した直後に消える人が出る。

### 1.9 お知らせ (#376) の後の戻し方

コードだけを、お知らせの出る前のデプロイに戻せる。`notifications` の表は expand で足しただけなので、残したままでよい。

- 戻している間に起きた出来事は、お知らせに記録されない。もう一度出しても、後からは作られない。安全に関わるメールは今までどおり届く
- 戻す前のお知らせは表に残り、もう一度出せばまた見える。戻している間は 90 日の掃除が動かないが、出し直した後の掃除でまとめて消える
- **`notifications` の表を消さない。** お知らせは出来事と同じトランザクションで書くので、お知らせのあるコードが動いている間に表がないと、招待・参加の承認・退会の申し込みなどがすべて失敗する。これらが「relation "notifications" does not exist」で失敗していたら、本番の migrate が当たっているかを確かめる

## 2. DB を戻す (最後の手段)

**基本は DB を戻さない。** migration は、1.5 と 1.6 の例外を除いて expand だけなので、1 で戻してよいデプロイなら、コードを戻せば今の DB で動く。DB を戻すと、問題が出たあとに利用者が書いたデータも消える。

DB を戻すのは、データそのものが壊れた・消えたときだけにする。

### 2.1 戻せる期間

Neon の history window (この範囲の任意の時刻に戻せる):

- Free プラン: **6 時間** (変更履歴は 1 プロジェクトあたり 1 GB まで)
- 有料プラン: 既定は 1 日 (Launch は最大 7 日、Scale は最大 30 日)

出典: Neon の公式文書 (Plans・Instant restore のページ。2026-12 時点)。Free プランでは 6 時間を過ぎると戻せないので、データの問題に気づいたらすぐ動く。

### 2.2 手順 (point-in-time restore)

1. まず 1.1 でコードを戻し、必要なら壊れる書き込みを止める
2. Neon Console で本番のプロジェクトを開き、production ブランチを選ぶ
3. Backup & Restore のページで、戻したい日時 (または LSN) を選ぶ (画面の名前は変わりうるので、Neon の Instant restore の文書に合わせる)
   - 別のブランチの内容から戻すときは、Branches のページの Restore を使う
4. 戻す前に、その時刻のデータを読むだけで確かめる (Preview data の Browse・Query・Compare schemas)
   - **戻したい時刻に `account_deletions` の表があるとき (退会 (#360) を出した後) は、production をその時刻に直接戻さない。** その後に退会した人の申し込みの行も期限の過ぎたまま戻り、その後の取り消しは消えているので、アプリがつながった直後に、退会がもう一度実行される。次の順にする
     1. Branches のページで、production の戻したい時刻から新しいブランチを作る (アプリはつながらない)
     2. SQL Editor で **そのブランチを選び**、1.8 の SQL を流して、確かめの SELECT が 0 なのを見る
     3. 5 では、時刻ではなく、このブランチの内容で production を Restore する
   - 戻した後、退会し直すべき人の申し込みは、延ばした期限の後に実行される。その間、本人は取り消せる
5. Restore を実行する
   - ブランチの全データベースが、その時刻の内容に **上書き** される (マージではない)
   - 接続は一時的に切れる
   - 戻す前の状態は `production_old_<時刻>` のようなバックアップのブランチとして残る。そこから必要なデータを拾える
6. 戻した時刻より後の migration は DB から消えている。main のコードがその migration を前提にしているなら、手動の `gh workflow run migrate-production.yml --ref main -f confirm="migrate production"` で流し直す (承認が要る。手順は team-operation.md)。CI の `migrate` は、前に CI が成功した main の commit からマイグレーションの変更があるときだけ動き、DB が戻ったことは知らないので、当て直しには使えない (main の CI の run を再実行しても skipped のまま)
7. 必要なデータを拾い終え、動きを確かめたら、4 で作ったブランチと 5 の `production_old_<時刻>` を Neon Console で消す。残すと、退会した人のデータも残り続ける。消すと戻せないので、名前と中身を見てから消す

### 2.3 Preview の DB に残る、退会した人のデータ (#360)

Preview の DB (Neon の develop ブランチ) は本番の写しなので、作り直すまで、本番で退会した人のデータが残る。退会のコードを本番に出した後に 1 回、その後は必要なときに作り直す。

1. develop へのマージを止める
2. Neon Console で develop ブランチを開き、**Reset from parent** を実行する。ブランチの中身は、本番の今の中身になる (develop だけにあったデータは消える。接続文字列は変わらない)
3. 本番にまだない migration が develop にあれば、develop の最新の CI を Re-run して `migrate-develop` を流し直す
4. Preview を開き、ログインと同期ができるのを確かめる

本番の申し込みの行も写しに入るが、行に環境 (`environment`) が入っているので、Preview は本番の申し込みを実行しない。

## 3. Upstash の回数の制限が誤って利用者を止めているとき

回数の制限 (`src/infrastructure/rate-limit/`) は、`UPSTASH_REDIS_REST_URL` と `UPSTASH_REDIS_REST_TOKEN` の **両方** があるときだけ Redis で数え、どちらかが無ければ各サーバーのメモリで数える (`src/infrastructure/redis/client.ts` の `getRedis()` が null を返す)。

1. Vercel Dashboard > Project > Settings > Environment Variables で、Production の `UPSTASH_REDIS_REST_URL`・`UPSTASH_REDIS_REST_TOKEN` を消す (値は Upstash の Console からいつでも取り直せる)
2. Deployments で今の本番デプロイを **Redeploy** する (環境変数の変更は、新しいデプロイにしか効かない。1.1 の Rollback 中なら、できたデプロイを Promote する)
3. メモリでの数え方に切り替わる。数はサーバーのインスタンスごとで、デプロイや再起動で消えるので、Redis より緩くなる
4. 原因 (制限の値・キーの取り方) を直してリリースしたら、環境変数を戻して再デプロイする

いま Redis を使うのは回数の制限だけ。Better Auth の secondaryStorage を同じ Redis に向けたあと (#61) は、変数を消すと認証にも響くので、この節を直す。

制限の値を変えるだけなら、`src/infrastructure/rate-limit/policies.ts` を直してリリースする (通常の手順)。

## 4. 承認

- 戻すときも、本番の DB に触る job (main への push の `Migrate Production DB`〈マイグレーションの変更があるときだけ動く〉、手動の `migrate-production.yml`) は GitHub の production 環境の承認が要る。承認できるのは Required reviewers に入っている人だけ
- Vercel の Promote・環境変数の変更・Neon の Restore は、それぞれの Dashboard の権限で行う。行ったら、何をいつ戻したかを Issue に残す
