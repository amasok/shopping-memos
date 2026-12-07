#!/usr/bin/env bash
# db_fingerprint.sh の確認。
set -euo pipefail

fp="$(cd "$(dirname "$0")" && pwd)/db_fingerprint.sh"

fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
run() { printf '%s' "$1" | bash "$fp"; }
sha() {
  if command -v sha256sum >/dev/null 2>&1; then printf '%s' "$1" | sha256sum | cut -d' ' -f1
  else printf '%s' "$1" | shasum -a 256 | cut -d' ' -f1; fi
}

base="postgresql://user:pass@ep-abc-123.ap-southeast-1.aws.neon.tech/neondb?sslmode=require"
want="$(sha "ep-abc-123.ap-southeast-1.aws.neon.tech/neondb")"
got="$(run "$base")"
[ "$got" = "$want" ] || fail "host/DB 名の SHA-256 にならない: $got"
case "$got" in *[!0-9a-f]*) fail "16 進の小文字でない: $got" ;; esac
[ "${#got}" -eq 64 ] || fail "64 文字でない: $got"

# 同じ DB を指す書き方の違いは、同じ値になる
for v in \
  "postgres://other:secret@ep-abc-123-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require&channel_binding=require" \
  "postgresql://user:pass@EP-ABC-123.ap-southeast-1.aws.neon.tech:5432/neondb/" \
  "postgresql://us@er:p@ss@ep-abc-123.ap-southeast-1.aws.neon.tech/neondb#frag" \
  "postgresql://user:pass@ep-abc-123.ap-southeast-1.aws.neon.tech/neondb?options=a@b" \
  "  postgresql://user:pass@ep-abc-123.ap-southeast-1.aws.neon.tech/neondb
"; do
  [ "$(run "$v")" = "$want" ] || fail "同じ DB なのに値が違う: $v"
done

# 別の host・別の DB 名は、別の値になる
[ "$(run "postgresql://user:pass@ep-other-456.ap-southeast-1.aws.neon.tech/neondb")" != "$want" ] || fail "別の host が同じ値になった"
[ "$(run "postgresql://user:pass@ep-abc-123.ap-southeast-1.aws.neon.tech/otherdb")" != "$want" ] || fail "別の DB 名が同じ値になった"

# 空の入力・引数は失敗する (URL を引数で受けない)
if run "" >/dev/null 2>&1; then fail "空の入力が通った"; fi
if run "  
 " >/dev/null 2>&1; then fail "空白だけの入力が通った"; fi
if out=$(printf '%s' "$base" | bash "$fp" "$base" 2>&1); then fail "引数の URL が通った"; fi
case "$out" in *pass*) fail "エラーの文に URL が出た: $out" ;; esac

# 出力は fingerprint の 1 行だけで、URL を含まない
out="$(run "$base" 2>&1)"
[ "$out" = "$want" ] || fail "出力に fingerprint 以外が混ざった: $out"

echo "ok: db_fingerprint"
