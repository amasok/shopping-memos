-- #299 の段階 6（expand）。移行しない利用者の個人のデータを期限で消す前の、知らせの記録の表を足す。今ある表の行は変わらない。
-- 外部キーを足す間、users への書き込みを待たせる。長いトランザクションに当たったら、後ろのクエリを
-- 待たせ続けず失敗させる（流し直せばよい）
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "dormant_purge_notices" (
	"user_id" text NOT NULL,
	"kind" text NOT NULL,
	"sent_at" timestamp NOT NULL,
	CONSTRAINT "dormant_purge_notices_user_id_kind_pk" PRIMARY KEY("user_id","kind"),
	CONSTRAINT "dormant_purge_notices_kind_check" CHECK ("dormant_purge_notices"."kind" in ('30d', '7d'))
);
--> statement-breakpoint
ALTER TABLE "dormant_purge_notices" ADD CONSTRAINT "dormant_purge_notices_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
