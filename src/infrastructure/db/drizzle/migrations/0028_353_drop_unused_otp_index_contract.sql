-- #353。otp_events の使わない索引を消す（ip は暗号文で、検索の条件に使わない）。
-- 索引だけなので、前のリリースのコードが動いたままで当てられる。行と、ほかの索引には触らない。
-- 長いトランザクションに当たったら、後ろのクエリを待たせ続けず失敗させる（流し直せばよい）
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
DROP INDEX "otp_events_email_ip_kind_created_idx";
