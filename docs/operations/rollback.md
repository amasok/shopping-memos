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
   - Hobby プランでは、戻せるのは直前の本番デプロイだけ (要確認。画面に出る候補に従う)
3. 本番の URL で、問題が消えたことを確かめる

注意:

- Rollback のあと、Vercel は新しい本番デプロイを本番のドメインに自動で割り当てなくなる。1.2 で直したコードが main に入ったら、そのデプロイを Promote するか、Rollback の取り消し (Undo Rollback) で自動の割り当てに戻す
- 戻した先のデプロイは、そのデプロイのときの環境変数で動く。環境変数を変えて効かせたいときは 3 の手順で再デプロイする
- 戻した先のコードは、今の DB で動く必要がある。migration は expand (足すだけ) なので、古いコードは新しい列・テーブルを無視してそのまま動く (`.claude/rules/team-operation.md` の「DB の変更を含むリリース」)

### 1.2 main を revert して揃える

Rollback は一時しのぎ。main のコードと本番を揃えるため、問題のコミットを revert する。

1. develop から `fix/revert-<対象>` を切り、問題のコミットを `git revert` する (main への直接 push はしない)
   - **migration のファイル (`src/infrastructure/db/drizzle/migrations/` の SQL と `meta/_journal.json`) は revert に含めない**。本番の DB には当たったままなので、ファイルを消すと DB と記録がずれる。列やテーブルを消したいときは、別のリリースで contract として扱う
2. develop 向けの PR → develop → main のリリースの PR (merge commit) の順で取り込む
3. main への push で CI の `Migrate Production DB` が **承認待ち** になる (production 環境の Required reviewers)。Actions の画面で承認する。適用済みの migration は飛ばされるので、新しい migration が無ければ何も変わらない
4. main のデプロイが Ready になったら、1.1 の注意のとおり Promote する (または Undo Rollback)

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
3. Backup & Restore > Restore from history を開く
   - 同じブランチの過去に戻す: 「From history」で時刻 (または LSN) を指定する
   - 別のブランチから戻す: 「From another branch」で元のブランチと時刻を選ぶ
4. 戻す前に Time Travel Assist で、その時刻のデータを読むだけのクエリで確かめる
5. Restore を実行する
   - ブランチの全データベースが、その時刻の内容に **上書き** される (マージではない)
   - 接続は一時的に切れるが、接続文字列は変わらない
   - 戻す前の状態は `production_old_<時刻>` のようなバックアップのブランチとして残る。そこから必要なデータを拾える
6. 戻した時刻より後の migration は DB から消えている。main のコードがその migration を前提にしているなら、`Migrate Production DB` を流し直す (承認が要る。`gh workflow run migrate-production.yml` の手順は team-operation.md)

## 3. Upstash の回数の制限が誤って利用者を止めているとき

回数の制限 (`src/infrastructure/rate-limit/`) は、`UPSTASH_REDIS_REST_URL` と `UPSTASH_REDIS_REST_TOKEN` の **両方** があるときだけ Redis で数え、どちらかが無ければ各サーバーのメモリで数える (`src/infrastructure/redis/client.ts` の `getRedis()` が null を返す)。

1. Vercel Dashboard > Project > Settings > Environment Variables で、Production の `UPSTASH_REDIS_REST_URL`・`UPSTASH_REDIS_REST_TOKEN` を消す (値は Upstash の Console からいつでも取り直せる)
2. Deployments で今の本番デプロイを **Redeploy** する (環境変数の変更は、新しいデプロイにしか効かない)
3. メモリでの数え方に切り替わる。数はサーバーのインスタンスごとで、デプロイや再起動で消えるので、Redis より緩くなる
4. 原因 (制限の値・キーの取り方) を直してリリースしたら、環境変数を戻して再デプロイする

制限の値を変えるだけなら、`src/infrastructure/rate-limit/policies.ts` を直してリリースする (通常の手順)。

## 4. 承認

- 戻すときも、本番の DB に触る job (main への push の `Migrate Production DB`、手動の `migrate-production.yml`) は GitHub の production 環境の承認が要る。承認できるのは Required reviewers に入っている人だけ
- Vercel の Promote・環境変数の変更・Neon の Restore は、それぞれの Dashboard の権限で行う。行ったら、何をいつ戻したかを Issue に残す
