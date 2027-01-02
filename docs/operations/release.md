# リリースの手順

main から Preview へ、`v*` のタグから本番へ出す (#460)。ブランチ・リリース・本番の migrate の決まりは、この文書が正。

```
作業ブランチ ─ PR ─▶ main ─ preview.yml: 開発用 DB の migrate → develop を進める ─▶ Preview (list-dev.kounoco.net)
                      │
                      └─ タグ vX.Y.Z ─ release.yml: CI → 承認 → 本番の migrate → production を進める ─▶ 本番 (list.kounoco.net)
```

- 人が触るブランチは main と作業ブランチだけ。`develop` と `production` は「いま Preview・本番に出ているコミット」を指す印で、Actions が前にだけ進める。直接書き換えず、PR も作らない (Neon の develop ブランチは、これとは別の、開発用の DB)
- main はいつでも出せる状態に保つ。できていない機能はスイッチの裏に置く
- 本番に出すのは、ユーザーの確認を取ってから
- #460 の「進め方」の 4 (production ブランチと、下の「リポジトリの設定」) が済むまで、タグは付けない
- `develop` の保護 (PR 必須・必須チェック) は、最初に main に入れる前に外しておく。残っていると `Preview` の `Advance develop` が失敗する。先に入ってしまったら、外した後にその job を Re-run する

## 出す

1. main に入れた後、Actions の `Preview` の成功を見て、Preview で動きを確かめる
2. 出すコミットと、前のタグからの差分を確かめる

   ```sh
   git fetch origin --tags
   git rev-parse origin/main
   git log --oneline <前のタグ>..origin/main
   ```

3. DB の変更があれば、下の「DB の変更」に合っているかを確かめる。データを書き換える・消す migration の前には、Neon で本番のブランチのバックアップを作る
4. **ユーザーの確認を取ってから**、タグを付ける。`<sha>` は Preview で確かめたコミット

   ```sh
   gh release create vX.Y.Z --target <main の sha> --generate-notes
   ```

5. Actions の `Release` で、`Check Tag` の Summary に出る migration の一覧を見る。「要確認」の印があれば、**1 つ前のリリースのコードが、消す・変える表や列をもう使っていないこと**を確かめる
6. CI が通ると `Migrate Production DB` が承認待ちになる。承認すると、migrate → production を進める → 新しい版が本番で動いていることの確認、まで進む

設定の画面の「アプリ情報」に出る版は、本番のビルドのときに、そのコミットのタグから自動で入る (`src/infrastructure/env/releaseVersion.ts`)。手で書き換えない。タグを読めなかったときは、コミットの先頭 7 文字が出る。Preview はいつもコミットの先頭。

失敗したとき:

- migrate が失敗したら、production は進まず、本番のコードは前のまま。原因を直せるなら `gh run rerun <run id> --failed` (もう一度承認する)
- コードを直すときは、main で直して次の番号のタグを付ける。**タグは付け替えない・使い回さない**
- 最後の `Deploy` だけが失敗したら、Vercel の Deployments を見る。Instant Rollback の後は、新しいデプロイを Promote するまで本番に出ない (`rollback.md` の 1.1)。Promote した後に `gh run rerun <run id> --failed` で確かめ直す
- `Preview` が develop を進められずに失敗したら、develop が main から枝分かれしていないかと、ブランチ保護を見る
- `Preview` の `Confirm Preview Deploy` が失敗したら、Vercel の Deployments で develop の最新のコミットを見る。ビルドの失敗なら main で直す。デプロイが作られていなければ (#468)、同じコミットで始め直し、できたら `gh run rerun <run id> --failed` で確かめ直す。確かめ直しは、そのコミットを本番に出す前にする (本番のデプロイも同じ名前の状態を残すので、見分けられない)

  ```sh
  # deploy.json: {"name":"shopping-memos","project":"<project id>","gitSource":{"type":"github","repoId":<repo id>,"ref":"develop","sha":"<sha>"}}
  npx vercel api "/v13/deployments?teamId=<team id>" -X POST --input deploy.json
  ```

## DB の変更

migrate はデプロイより先に当たり、しばらくは **1 つ前のリリースのコードが、新しい形の DB で動く**。「足す → 切り替える → 消す」を別々のリリースに分ける。

- **足す** (expand): 列・表・インデックスを足すだけの変更は、それを使うコードと同じリリースでよい
- **消す・変える** (contract): 列・表の削除、名前や型の変更、データの削除は、それを使わないコードが本番に出た後の、別のリリースにする。**出す直前まで main に入れない** (main にあると、急ぎの直しのタグと一緒に当たるため)
- 既存の列の `SET NOT NULL`・`DROP DEFAULT` や、制約の追加 (UNIQUE・CHECK・FK) も、1 つ前のコードの書き込みを失敗させることがある。一覧の印は `DROP`・`RENAME`・`TRUNCATE`・`DELETE FROM`・`SET DATA TYPE` にしか付かないので、レビューで確かめる

## 戻す

`rollback.md` の手順にする。急ぐときは Vercel の Instant Rollback、その後に main で revert して新しいタグを付ける。DB は戻さない。

## 急ぎの直し

main から作業ブランチを切って直し、ふつうと同じく PR → main → 新しいタグで出す。main にあるほかの変更も一緒に出る。待てないときは、先に Instant Rollback で戻す。

## リポジトリの設定

本番を守っているのは、ワークフローの中の確認ではなく、次の設定。

- Production 環境: Required reviewers に amasok を付け、管理者の迂回は切る。使える ref を `v*` のタグだけに絞る
- `NEON_DATABASE_URL` (本番の DB) は Production 環境の secret にだけ置く。リポジトリの secret に `NEON_DATABASE_URL` を置かない (環境を使わない job から、どのブランチでも読めてしまうため)
- リポジトリの変数 `PRODUCTION_DB_FINGERPRINT`: 開発用の migrate が本番の DB を指していないかを確かめるのに使う。ないと `Preview` が失敗する (求め方は `AGENTS.md` の「CI が使う DB の接続先」)
- main: PR と、Test・Build・E2E Tests・Scripts and Specs を必須にする
- develop・production: force push と削除を禁止する。PR と必須チェックは付けない (付けると、Actions が進められない)
- `v*` のタグ: 書き換えと削除を禁止する
- Vercel: 本番ブランチは `production`。`vercel.json` では production と develop だけをデプロイする。main は加えない (main が本番の DB につながるおそれがあるため)
