-- #428 の段階 1（expand）。グループを外部のエージェントに使わせる設定と、メンバーごとの許可の列を足す。
-- 今ある行はどれも「オフ・許可なし」になる。前の版のコードは、この列を読まない・書かないのでそのまま動く。
-- 長いトランザクションに当たったら、後ろのクエリを待たせ続けず失敗させる（流し直せばよい）
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "group_join_requests" ADD COLUMN "agents_acknowledged" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "group_members" ADD COLUMN "agents_allowed_at" timestamp;--> statement-breakpoint
ALTER TABLE "groups" ADD COLUMN "agents_requested_at" timestamp;--> statement-breakpoint
ALTER TABLE "groups" ADD COLUMN "agents_delete_allowed_at" timestamp;
