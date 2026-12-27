# infra

Vercel のプロジェクト `shopping-memos` の設定を Terraform で管理する。

- 管理するのは、プロジェクトの設定 (フレームワーク・Git 連携・ビルドの設定など) だけ。
- **環境変数は Terraform で管理しない。** Vercel の画面で追加・変更する。`project.tf` に `environment` を書かず、環境変数のリソースも使わないので、Terraform は環境変数を読まず、変えない。
- `vercel.json` の設定 (`regions`・`git.deploymentEnabled`) はここに書かない。
- カスタムドメイン `list.kounoco.net` と、Preview (git の develop ブランチ。Actions が main に合わせて進める) の `list-dev.kounoco.net` は `domain.tf` で付ける。DNS (CNAME) は amasok/infra の `cloudflare/` で管理する。`shopping-memos.vercel.app` は `list.kounoco.net` へ 308 で移す。
  - `shopping-memos.vercel.app` は Vercel が作ったドメインなので、新しい環境では先に取り込む: `terraform import vercel_project_domain.vercel_app "<プロジェクト ID>/shopping-memos.vercel.app"` (ID はコミットしないので、`import` ブロックにしない)
- CI では plan・apply を回さない (public リポジトリでは Actions のログに値が出るため)。手元で実行する。

## 必要な環境変数

| 環境変数 | 値 |
|---|---|
| `VERCEL_API_TOKEN` | Vercel の API トークン |
| `TF_VAR_vercel_team_id` | Vercel のチーム ID (`team_...`)。`GET https://api.vercel.com/v2/teams` で取れる |
| `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` | state を置く R2 の API トークン |

## state

state は非公開の R2 バケットに置く。置き場所は、コミットしない `infra/backend.hcl` に書く。

```hcl
bucket    = "<state 用のバケット>"
key       = "apps/shopping-memos.tfstate"
endpoints = { s3 = "https://<Cloudflare のアカウント ID>.r2.cloudflarestorage.com" }
```

## 使い方

```sh
cd infra
terraform init -backend-config=backend.hcl
terraform fmt -check
terraform validate
terraform plan    # 差分がないこと (初回は "1 to import, 0 to add, 0 to change, 0 to destroy") を確かめる
terraform apply
```

- 既存のプロジェクトは `imports.tf` の `import` ブロックで取り込む (プロジェクト名で指定するので、ID は書かない)。
- `vercel_project` を消すと、Vercel のプロジェクトごと消える。`prevent_destroy` で止めている。
- ID や接続先 (チーム ID・アカウント ID・プロジェクト ID) はコミットしない。plan の出力にも ID が出るので、Issue や PR に貼らない。
