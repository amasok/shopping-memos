#!/usr/bin/env bash
# Vercel の Preview のビルドで、DATABASE_URL が本番の DB を指していたら止める (#460)。
# DATABASE_URL は Production と Preview で共通の値が入ることがあり、Preview のブランチを替えたときなどに
# 本番の DB につながるおそれがあるため。npm run build の前に毎回動く。
#
# 比べる相手は環境変数 PRODUCTION_DB_FINGERPRINT (本番の「host/DB 名」の SHA-256。秘密ではない。scripts/db_fingerprint.sh)。
# 確かめられないとき (値がない・形が違う) も止める。Preview のほか (本番・CI・手元) では何もしない。
# 接続文字列はログに出さない。
set -euo pipefail

[ "${VERCEL_ENV:-}" = "preview" ] || exit 0

die() { printf 'check_preview_db.sh: %s\n' "$*" >&2; exit 1; }

want="$(printf '%s' "${PRODUCTION_DB_FINGERPRINT:-}" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"
[[ "$want" =~ ^[0-9a-f]{64}$ ]] || die "Preview の環境変数 PRODUCTION_DB_FINGERPRINT がないか、SHA-256 の形ではないため、DB の接続先を確かめられません (#460)"
# 形が違うと指紋が一致せず、本番を指していても通ってしまうので、読める形のものだけを比べる
url="${DATABASE_URL:-}"
url="${url//[[:space:]]/}"
[[ "${url%%[?#]*}" =~ ^postgres(ql)?://.+@[^/@]+/[A-Za-z0-9_-]+/?$ ]] || die "DATABASE_URL が postgresql://<認証情報>@<host>/<DB 名> の形ではありません (#460)"

got="$(printf '%s' "$DATABASE_URL" | bash "$(dirname "$0")/db_fingerprint.sh")" || die "DATABASE_URL を読み取れません (#460)"
[ "$got" != "$want" ] || die "Preview の DATABASE_URL が本番の DB を指しています。開発用の DB の接続文字列に直してください (#460)"
echo "check_preview_db.sh: Preview の DB は本番ではありません"
