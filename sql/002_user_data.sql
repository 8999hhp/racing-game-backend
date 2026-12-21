-- VESPER 暮星极速 · 账号完整数据持久化
-- 金币钱包、累计拾取、用户偏好（座驾/难度/静音）以及每场比赛的拾取统计。

ALTER TABLE players
  ADD COLUMN coins BIGINT UNSIGNED NOT NULL DEFAULT 0 AFTER best_lap_ms,
  ADD COLUMN total_coins_collected BIGINT UNSIGNED NOT NULL DEFAULT 0 AFTER coins,
  ADD COLUMN selected_car VARCHAR(24) NOT NULL DEFAULT 'stratos' AFTER total_coins_collected,
  ADD COLUMN difficulty ENUM('rookie', 'pro', 'legend') NOT NULL DEFAULT 'pro' AFTER selected_car,
  ADD COLUMN muted TINYINT(1) NOT NULL DEFAULT 0 AFTER difficulty;

ALTER TABLE race_results
  ADD COLUMN coins_collected SMALLINT UNSIGNED NOT NULL DEFAULT 0 AFTER best_lap_ms,
  ADD COLUMN nitro_collected TINYINT UNSIGNED NOT NULL DEFAULT 0 AFTER coins_collected;
