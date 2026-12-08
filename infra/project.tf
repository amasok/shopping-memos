# Vercel のプロジェクト設定。今の値をそのまま書いている。
#
# 管理しないもの:
# - 環境変数: Vercel の画面で管理する。`environment` を書かず、
#   vercel_project_environment_variable(s) も使わないので、provider は既存の環境変数を読まず、変えない。
# - vercel.json の設定 (regions・git.deploymentEnabled): デプロイごとに vercel.json が効くので、ここには書かない。
#   関数のリージョンはプロジェクトの既定値 (resource_config.function_default_regions) もあるが、
#   vercel.json の regions と二重になるので書かない (provider は書かない値を変えない)。
resource "vercel_project" "this" {
  name      = "shopping-memos"
  framework = "nextjs"

  git_repository = {
    type              = "github"
    repo              = "amasok/shopping-memos"
    production_branch = "main"
  }

  # package.json の engines.node (22.x) とそろえる。ビルドでは engines.node が優先される。
  node_version                                      = "22.x"
  build_machine_type                                = "basic"
  automatically_expose_system_environment_variables = true
  auto_assign_custom_domains                        = true
  prioritise_production_builds                      = true
  on_demand_concurrent_builds                       = false
  preview_deployments_disabled                      = false
  customer_success_code_visibility                  = false
  directory_listing                                 = false
  git_fork_protection                               = true
  git_lfs                                           = false
  protected_sourcemaps                              = false

  git_comments = {
    on_commit       = false
    on_pull_request = true
  }

  git_provider_options = {
    create_deployments = true
  }

  oidc_token_config = {
    issuer_mode = "team"
  }

  vercel_authentication = {
    deployment_type = "standard_protection_new"
  }

  # 消すとプロジェクトごと消え、デプロイも止まる。
  lifecycle {
    prevent_destroy = true
  }
}
