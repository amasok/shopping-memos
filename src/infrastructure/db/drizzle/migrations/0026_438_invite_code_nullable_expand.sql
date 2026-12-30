-- #438 のリリース A（expand）。8 文字の招待コードを書かないコードでもグループを作れるように、NOT NULL だけを外す。
-- 前の版のコードはコードを書き続けるので、そのまま動く。
-- schema.ts と snapshot からは、招待コードの列 3 つ（groups.invite_code・invite_enabled・invite_code_expires_at）と
-- 表 2 つ（invite_links・invite_code_attempts）を外してある。DB にはまだ残っていて、リリース B の migration で消す。
-- 前の版のコードがまだ読み書きするので、ここで DROP を足さない。
-- 長いトランザクションに当たったら、後ろのクエリを待たせ続けず失敗させる（流し直せばよい）
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "groups" ALTER COLUMN "invite_code" DROP NOT NULL;
