-- #433（expand）。外部のエージェントの操作の件数の列を、お知らせに足すだけ。NULL を許し、既定値もないので、今ある行は書き換えず、
-- 今の本番のコードもそのまま動く。
-- 列を足す間、notifications を強くロックする。長いトランザクションに当たったら、後ろのクエリを
-- 待たせ続けず失敗させる（流し直せばよい）
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "item_count" integer;
