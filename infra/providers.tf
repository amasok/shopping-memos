# API トークンは環境変数 VERCEL_API_TOKEN で渡す (ここには書かない)。
provider "vercel" {
  team = var.vercel_team_id
}
