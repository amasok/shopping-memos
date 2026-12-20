#!/usr/bin/env bash
# 実 DB が必要なテスト（src/**/*.db.test.ts。#151）を流す。
#
#   npm run test:db
#
# docker compose の postgres（shopping-memos-db）に一時 DB を作り、db:migrate して、テストを流し、終わったら消す。
# .env は読まない。DATABASE_URL などはこのスクリプトの環境変数で渡す
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
PG_CONTAINER="${E2E_PG_CONTAINER:-shopping-memos-db}"
DB_NAME="sm_dbtest_$(date +%s)_$$"

docker exec "${PG_CONTAINER}" pg_isready -U postgres >/dev/null 2>&1 || {
  echo "[test-db] postgres（${PG_CONTAINER}）が動いていません。docker compose up -d postgres を実行してください。" >&2
  exit 1
}

cleanup() {
  docker exec "${PG_CONTAINER}" psql -U postgres -q -c "DROP DATABASE IF EXISTS \"${DB_NAME}\" WITH (FORCE)" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker exec "${PG_CONTAINER}" psql -U postgres -v ON_ERROR_STOP=1 -q -c "CREATE DATABASE \"${DB_NAME}\"" >/dev/null

export DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:5432/${DB_NAME}"
export OWNERSHIP_DB_TEST_URL="${DATABASE_URL}"
# マイグレーションのテスト（#62 O3）は、このサーバーに専用の DB を作って消す
export DB_TEST_URL="${DATABASE_URL}"
# 列の暗号化（#297）。テスト用の鍵（"test-only-field-key-v1-000000000"）で、書き込みの暗号化を有効にして流す
export FIELD_ENCRYPTION_KEYS="1:dGVzdC1vbmx5LWZpZWxkLWtleS12MS0wMDAwMDAwMDA="
export FIELD_ENCRYPTION_ACTIVE_KEY="1"
export FIELD_ENCRYPTION_WRITE="on"
# メールの照合の鍵（"test-only-email-lookup-key-00000"）
export EMAIL_LOOKUP_KEY="dGVzdC1vbmx5LWVtYWlsLWxvb2t1cC1rZXktMDAwMDA="
npm run db:migrate
# SQL ログ（開発用の logger）が多いので --silent で出さない
npx vitest run --silent --testTimeout=30000 .db.test.ts "$@"
