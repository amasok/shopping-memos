# 本番で問題が起きたときの戻し方

本番 (main のデプロイ) で不具合が出たときの手順。基本は **コードだけを先に戻し、DB は戻さない**。

## 0. まず決めること

| 症状 | 戻すもの | 節 |
|------|----------|----|
| 新しいコードで画面・API が壊れた | コード | 1 |
| データが壊れた・消えた (誤った migration、誤った更新) | DB (最後の手段) | 2 |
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
- 戻した先のコードは、今の DB で動く必要がある。migration は expand (足すだけ) なので、古いコードは新しい列・テーブルを無視してそのまま動く (`.claude/rules/team-operation.md` の「DB の変更を含むリリース」)

### 1.2 main を revert して揃える

Rollback は一時しのぎ。main のコードと本番を揃えるため、問題のコミットを revert する。

1. develop から `fix/revert-<対象>` を切り、問題のコミットを `git revert` する (main への直接 push はしない。問題のコミットが merge commit なら `git revert -m 1 <sha>`)
   - **戻すのはアプリのコードだけ。DB の定義 (`src/infrastructure/db/drizzle/schema.ts`) と `src/infrastructure/db/drizzle/migrations/` の全部 (SQL・`meta/_journal.json`・`meta/*_snapshot.json`) は revert に含めない** (`git revert --no-commit` のあと、これらを `git checkout HEAD -- <path>` で戻してからコミットする)。本番の DB には当たったままなので、ファイルを戻すと DB と記録がずれる。schema.ts だけが古くなると、次の `npm run db:generate` で DROP の migration ができ、別のリリースに紛れて本番のデータを消す。列やテーブルを消したいときは、別のリリースで contract として扱う
2. develop 向けの PR → develop → main のリリースの PR (merge commit) の順で取り込む
3. main への push で、前に CI が成功した main の commit からマイグレーションの変更があれば、CI の `Migrate Production DB` が **承認待ち** になる (production 環境の Required reviewers)。Actions の画面で承認する。変更が無ければ `migrate` job は skipped になり、承認は要らない
4. main のデプロイが Ready になったら、1.1 の注意のとおり Promote する

## 2. DB を戻す (最後の手段)

**基本は DB を戻さない。** migration は expand だけなので、コードを戻せば古いコードは今の DB で動く。DB を戻すと、問題が出たあとに利用者が書いたデータも消える。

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
5. Restore を実行する
   - ブランチの全データベースが、その時刻の内容に **上書き** される (マージではない)
   - 接続は一時的に切れる
   - 戻す前の状態は `production_old_<時刻>` のようなバックアップのブランチとして残る。そこから必要なデータを拾える
6. 戻した時刻より後の migration は DB から消えている。main のコードがその migration を前提にしているなら、手動の `gh workflow run migrate-production.yml --ref main -f confirm="migrate production"` で流し直す (承認が要る。手順は team-operation.md)。CI の `migrate` は、前に CI が成功した main の commit からマイグレーションの変更があるときだけ動き、DB が戻ったことは知らないので、当て直しには使えない (main の CI の run を再実行しても skipped のまま)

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
