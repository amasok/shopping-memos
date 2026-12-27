#!/usr/bin/env bash
# check_preview_db.sh の確認。
set -euo pipefail

dir="$(cd "$(dirname "$0")" && pwd)"
check="$dir/check_preview_db.sh"
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }

prod="postgresql://user:s3cret@ep-prod-1.ap-southeast-1.aws.neon.tech/neondb?sslmode=require"
pooled="postgresql://user:s3cret@ep-prod-1-pooler.ap-southeast-1.aws.neon.tech/neondb"
dev="postgresql://user:s3cret@ep-dev-2.ap-southeast-1.aws.neon.tech/neondb?sslmode=require"
fp="$(printf '%s' "$prod" | bash "$dir/db_fingerprint.sh")"

# expect <ok|ng> <説明> <VERCEL_ENV> <DATABASE_URL> <PRODUCTION_DB_FINGERPRINT>
expect() {
  local got=ok out
  out="$(VERCEL_ENV="$3" DATABASE_URL="$4" PRODUCTION_DB_FINGERPRINT="$5" bash "$check" 2>&1)" || got=ng
  [ "$got" = "$1" ] || fail "$2: want=$1 got=$got ($out)"
  case "$out" in *s3cret* | *ep-prod* | *ep-dev*) fail "$2: 接続文字列がログに出た" ;; esac
}

expect ok "Preview で開発用の DB" preview "$dev" "$fp"
expect ng "Preview で本番の DB" preview "$prod" "$fp"
expect ng "Preview で本番の DB (pooler)" preview "$pooled" "$fp"
expect ng "指紋の大文字と空白は無視して比べる" preview "$prod" " $(printf '%s' "$fp" | tr '[:lower:]' '[:upper:]') "
expect ng "指紋がなければ止める" preview "$dev" ""
expect ng "指紋の形が違えば止める" preview "$dev" "abc"
expect ng "DATABASE_URL が空なら止める" preview "" "$fp"
expect ng "DB 名がなければ止める" preview "${prod%%/neondb*}" "$fp"
expect ng "DB 名が符号化されていれば止める" preview "${prod/neondb/neond%62}" "$fp"
expect ng "接続文字列でなければ止める" preview "ep-prod-1/neondb" "$fp"
expect ok "本番のビルドでは何もしない" production "$prod" "$fp"
expect ok "Vercel の外 (CI・手元) では何もしない" "" "$prod" ""

# npm run build が必ずこの確認を通る
grep -qF '"build": "bash scripts/check_preview_db.sh && next build"' "$dir/../package.json" || fail "npm run build がこの確認を通らない"
echo "ok: check_preview_db"
