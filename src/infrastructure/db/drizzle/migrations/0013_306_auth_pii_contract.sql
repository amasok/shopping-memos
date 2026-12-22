-- #306 のリリース B。平文を断るコードを出す前に、書き戻し（encrypt）のもれた平文を片付ける（design の「B の migration」）。
-- リリース A のコードが動いたままで当てられる（A はいつも ip_hash を書き、NULL の IP・User-Agent も読める）。
-- 暗号文の形の判定は ENVELOPE_SQL_PATTERN（crypto/fieldCipher.ts）と同じ正規表現。
-- otp_events は、NOT NULL にする間の強いロックを短くするため最後にする

-- 平文の残ったセッションは、IP と User-Agent だけを消し、ログインは続ける
UPDATE "auth_sessions" SET "ip_address" = NULL WHERE "ip_address" !~ '^s1\.[1-9][0-9]*\.[A-Za-z0-9_-]{38,}$';--> statement-breakpoint
UPDATE "auth_sessions" SET "user_agent" = NULL WHERE "user_agent" !~ '^s1\.[1-9][0-9]*\.[A-Za-z0-9_-]{38,}$';--> statement-breakpoint
-- 平文の検証の行は、どこからも引かれない形にする（行は期限の掃除で消える）
UPDATE "auth_verifications" SET "identifier" = 'legacy', "value" = '' WHERE "value" !~ '^s1\.[1-9][0-9]*\.[A-Za-z0-9_-]{38,}$';--> statement-breakpoint
UPDATE "users" SET "image" = NULL WHERE "image" IS NOT NULL;--> statement-breakpoint
-- 切り替えの前の行。HMAC の値（43 文字）と重ならないので、どの IP の回数にも数えない
UPDATE "otp_events" SET "ip_hash" = 'legacy' WHERE "ip_hash" IS NULL;--> statement-breakpoint
ALTER TABLE "otp_events" ALTER COLUMN "ip_hash" SET NOT NULL;
