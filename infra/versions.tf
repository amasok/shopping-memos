terraform {
  required_version = ">= 1.6.3"

  required_providers {
    vercel = {
      source  = "vercel/vercel"
      version = "~> 5.30"
    }
  }

  # state は R2 (S3 互換) に置く。バケット名・キー・エンドポイントは
  # `terraform init -backend-config=backend.hcl` で渡し、認証情報は環境変数
  # AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY で渡す (ここには書かない)。
  # ロックは使わない (操作するのは管理者 1 人)。
  backend "s3" {
    region                      = "auto"
    skip_credentials_validation = true
    skip_metadata_api_check     = true
    skip_region_validation      = true
    skip_requesting_account_id  = true
    skip_s3_checksum            = true
    use_path_style              = true
  }
}
