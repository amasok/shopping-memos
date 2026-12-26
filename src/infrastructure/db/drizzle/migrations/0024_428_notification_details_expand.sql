-- #428 の段階 3（expand）。グループの商品を操作したエージェントの、人ごとの内訳の列を、お知らせに足すだけ。
-- NULL を許し、既定値もないので、今ある行は書き換えず、前の版のコードもそのまま動く。
-- 長いトランザクションに当たったら、後ろのクエリを待たせ続けず失敗させる（流し直せばよい）
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "details" jsonb;
