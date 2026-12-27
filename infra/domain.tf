# カスタムドメイン。DNS (CNAME → cname.vercel-dns.com、プロキシ OFF) は
# amasok/infra の cloudflare/ で管理する。
#
# パスキーはこのドメインに結びつくので、名前を変えると登録したパスキーが使えなくなる。
resource "vercel_project_domain" "list" {
  project_id = vercel_project.this.id
  domain     = "list.kounoco.net"

  # 外すときは、先に amasok/infra の CNAME を消す。CNAME だけが残ると、
  # ほかの Vercel のアカウントがこのドメインを付けて乗っ取れる。
  lifecycle {
    prevent_destroy = true
  }
}

# 最初からある shopping-memos.vercel.app は、list.kounoco.net へ 308 で移す。
# ブラウザの中のデータ (IndexedDB) とログインはドメインごとなので、移すと vercel.app 側の
# ゲストのデータや未送信の変更には戻れなくなる (2026-12-08 に、ゲストで使う人がいないことを確かめて付けた)。
# Vercel が作ったドメインなので、Terraform に取り込んで (terraform import) 管理する。
resource "vercel_project_domain" "vercel_app" {
  project_id           = vercel_project.this.id
  domain               = "shopping-memos.vercel.app"
  redirect             = vercel_project_domain.list.domain
  redirect_status_code = 308

  # 消すと、本番の vercel.app のアドレスがプロジェクトから外れる。
  lifecycle {
    prevent_destroy = true
  }
}

# Preview の固定のドメイン (#347)。git_branch の develop は、main に入ると Actions が進める印 (#460)。
# Preview でもパスキーを使えるようにする。
# 本番のドメインの下の名前 (*.list.kounoco.net) にはしない。本番のパスキーを Preview の画面から求められるため。
# 足すときはここが先で、DNS (amasok/infra の CNAME) が後。外すときは CNAME が先 (list と同じ理由)。
resource "vercel_project_domain" "list_dev" {
  project_id = vercel_project.this.id
  domain     = "list-dev.kounoco.net"
  git_branch = "develop"

  lifecycle {
    prevent_destroy = true
  }
}
