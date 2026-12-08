# カスタムドメイン。DNS (CNAME → cname.vercel-dns.com、プロキシ OFF) は
# amasok/infra の cloudflare/ で管理する。
#
# パスキーはこのドメインに結びつくので、名前を変えると登録したパスキーが使えなくなる。
# shopping-memos.vercel.app からこのドメインへのリダイレクトは、Google ログインの
# リダイレクト URI にこのドメインを足してから、別に付ける。
resource "vercel_project_domain" "list" {
  project_id = vercel_project.this.id
  domain     = "list.kounoco.net"

  # 外すときは、先に amasok/infra の CNAME を消す。CNAME だけが残ると、
  # ほかの Vercel のアカウントがこのドメインを付けて乗っ取れる。
  lifecycle {
    prevent_destroy = true
  }
}
