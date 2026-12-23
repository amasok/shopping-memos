-- #300 の段階 1（expand）。グループの E2EE の表 6 つと、groups・e2ee_key_sets の列、otp_events の kind の 2 つの値を足すだけ。
-- 足す列はどれも NULL を許すので、今の本番のコードはそのまま動く。otp_events の制約は、許す値を増やして作り直す
-- 列と外部キーを足す間、groups・users・otp_events を強くロックする。長いトランザクションに当たったら、
-- 後ろのクエリを待たせ続けず失敗させる（流し直せばよい）。ログインのコードの送信と照合を長く待たせないよう、otp_events は最後にする
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "e2ee_group_key_wraps" (
	"key_id" text NOT NULL,
	"user_id" text NOT NULL,
	"sealed" text,
	"self_wrapped" text,
	"member_proof" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "e2ee_group_key_wraps_key_id_user_id_pk" PRIMARY KEY("key_id","user_id"),
	CONSTRAINT "e2ee_group_key_wraps_wrap_check" CHECK ("e2ee_group_key_wraps"."sealed" is not null or "e2ee_group_key_wraps"."self_wrapped" is not null)
);
--> statement-breakpoint
CREATE TABLE "e2ee_group_keys" (
	"id" text PRIMARY KEY NOT NULL,
	"group_id" text NOT NULL,
	"version" integer NOT NULL,
	"previous_wrapped" text,
	"access_hash" text NOT NULL,
	"created_by" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "e2ee_identity_keys" (
	"user_id" text PRIMARY KEY NOT NULL,
	"generation" integer NOT NULL,
	"public_key" text NOT NULL,
	"wrapped_private_key" text NOT NULL,
	"proof_hash" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "group_email_invites" (
	"id" text PRIMARY KEY NOT NULL,
	"group_id" text NOT NULL,
	"email_hash" text NOT NULL,
	"email" text NOT NULL,
	"created_by" text NOT NULL,
	"expires_at" timestamp NOT NULL
);
--> statement-breakpoint
CREATE TABLE "group_join_requests" (
	"group_id" text NOT NULL,
	"user_id" text NOT NULL,
	"kind" text NOT NULL,
	"public_key" text NOT NULL,
	"requested_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "group_join_requests_group_id_user_id_pk" PRIMARY KEY("group_id","user_id"),
	CONSTRAINT "group_join_requests_kind_check" CHECK ("group_join_requests"."kind" in ('join', 'rekey'))
);
--> statement-breakpoint
CREATE TABLE "group_qr_invites" (
	"id" text PRIMARY KEY NOT NULL,
	"group_id" text NOT NULL,
	"lookup_hash" text NOT NULL,
	"key_id" text NOT NULL,
	"wrapped" text NOT NULL,
	"created_by" text NOT NULL,
	"expires_at" timestamp NOT NULL
);
--> statement-breakpoint
ALTER TABLE "e2ee_key_sets" ADD COLUMN "group_encrypted_at" timestamp;--> statement-breakpoint
ALTER TABLE "groups" ADD COLUMN "current_key_id" text;--> statement-breakpoint
ALTER TABLE "groups" ADD COLUMN "encryption_started_at" timestamp;--> statement-breakpoint
ALTER TABLE "groups" ADD COLUMN "migrated_at" timestamp;--> statement-breakpoint
ALTER TABLE "groups" ADD COLUMN "rotation_needed_at" timestamp;--> statement-breakpoint
ALTER TABLE "e2ee_group_key_wraps" ADD CONSTRAINT "e2ee_group_key_wraps_key_id_e2ee_group_keys_id_fk" FOREIGN KEY ("key_id") REFERENCES "public"."e2ee_group_keys"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "e2ee_group_key_wraps" ADD CONSTRAINT "e2ee_group_key_wraps_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "e2ee_group_keys" ADD CONSTRAINT "e2ee_group_keys_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "e2ee_identity_keys" ADD CONSTRAINT "e2ee_identity_keys_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "group_email_invites" ADD CONSTRAINT "group_email_invites_group_id_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."groups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "group_email_invites" ADD CONSTRAINT "group_email_invites_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "group_join_requests" ADD CONSTRAINT "group_join_requests_group_id_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."groups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "group_join_requests" ADD CONSTRAINT "group_join_requests_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "group_qr_invites" ADD CONSTRAINT "group_qr_invites_group_id_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."groups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "group_qr_invites" ADD CONSTRAINT "group_qr_invites_key_id_e2ee_group_keys_id_fk" FOREIGN KEY ("key_id") REFERENCES "public"."e2ee_group_keys"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "group_qr_invites" ADD CONSTRAINT "group_qr_invites_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "e2ee_group_key_wraps_user_idx" ON "e2ee_group_key_wraps" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "e2ee_group_keys_group_version_idx" ON "e2ee_group_keys" USING btree ("group_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "group_email_invites_group_email_idx" ON "group_email_invites" USING btree ("group_id","email_hash");--> statement-breakpoint
CREATE INDEX "group_email_invites_email_idx" ON "group_email_invites" USING btree ("email_hash");--> statement-breakpoint
CREATE INDEX "group_email_invites_expires_idx" ON "group_email_invites" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "group_join_requests_user_idx" ON "group_join_requests" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "group_qr_invites_lookup_idx" ON "group_qr_invites" USING btree ("lookup_hash");--> statement-breakpoint
CREATE INDEX "group_qr_invites_group_idx" ON "group_qr_invites" USING btree ("group_id");--> statement-breakpoint
CREATE INDEX "group_qr_invites_expires_idx" ON "group_qr_invites" USING btree ("expires_at");--> statement-breakpoint
ALTER TABLE "otp_events" DROP CONSTRAINT "otp_events_kind_check";--> statement-breakpoint
ALTER TABLE "otp_events" ADD CONSTRAINT "otp_events_kind_check" CHECK ("otp_events"."kind" in ('sent', 'attempted', 'locked', 'unlocked', 'notified', 'alerted', 'passkey_registered', 'passkey_notified', 'group_invite_requested', 'group_invite_sent'));