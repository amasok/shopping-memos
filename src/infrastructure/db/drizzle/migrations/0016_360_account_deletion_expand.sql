-- #360 の段階 1（expand）。退会の申し込みの表と、退会した人の記録を残すための email_hash の列を足し、user_id の NOT NULL を外す。
-- 今の本番のコードは、2 つの表にいつも user_id を入れ、email_hash は入れないので、足す CHECK もそのまま通る。
-- 制約と外部キーを足す間、login_events・auth_record_views・users を強くロックする。長いトランザクションに当たったら、
-- 後ろのクエリを待たせ続けず失敗させる（流し直せばよい）
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "account_deletions" (
	"user_id" text PRIMARY KEY NOT NULL,
	"requested_at" timestamp NOT NULL,
	"execute_after" timestamp NOT NULL,
	"group_choices" jsonb NOT NULL,
	"warned_group_ids" text[] NOT NULL,
	"environment" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "auth_record_views" ALTER COLUMN "user_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "login_events" ALTER COLUMN "user_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "auth_record_views" ADD COLUMN "email_hash" text;--> statement-breakpoint
ALTER TABLE "login_events" ADD COLUMN "email_hash" text;--> statement-breakpoint
ALTER TABLE "account_deletions" ADD CONSTRAINT "account_deletions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "account_deletions_execute_after_idx" ON "account_deletions" USING btree ("execute_after");--> statement-breakpoint
ALTER TABLE "auth_record_views" ADD CONSTRAINT "auth_record_views_subject_check" CHECK (("auth_record_views"."user_id" is null) <> ("auth_record_views"."email_hash" is null));--> statement-breakpoint
ALTER TABLE "login_events" ADD CONSTRAINT "login_events_subject_check" CHECK (("login_events"."user_id" is null) <> ("login_events"."email_hash" is null));