-- VESPER 暮星极速 · 初始数据库结构（MySQL 8.0+）
-- 由 `pnpm db:migrate` 或 `pnpm db:migrate:prod` 自动执行一次。

CREATE TABLE IF NOT EXISTS players (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_general_ci NOT NULL,
  kind ENUM('guest', 'registered') NOT NULL DEFAULT 'guest',
  username VARCHAR(32) NULL,
  password_hash VARCHAR(100) NULL,
  nickname VARCHAR(24) NOT NULL,
  total_races INT UNSIGNED NOT NULL DEFAULT 0,
  total_wins INT UNSIGNED NOT NULL DEFAULT 0,
  best_race_ms INT UNSIGNED NULL,
  best_lap_ms INT UNSIGNED NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_players_username (username)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS personal_bests (
  player_id CHAR(36) CHARACTER SET ascii COLLATE ascii_general_ci NOT NULL,
  track_id VARCHAR(32) NOT NULL,
  difficulty ENUM('rookie', 'pro', 'legend') NOT NULL,
  best_race_ms INT UNSIGNED NULL,
  best_race_car VARCHAR(24) NULL,
  best_race_result_id CHAR(36) CHARACTER SET ascii COLLATE ascii_general_ci NULL,
  best_race_at DATETIME(3) NULL,
  best_lap_ms INT UNSIGNED NULL,
  best_lap_car VARCHAR(24) NULL,
  best_lap_result_id CHAR(36) CHARACTER SET ascii COLLATE ascii_general_ci NULL,
  best_lap_at DATETIME(3) NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (player_id, track_id, difficulty),
  KEY idx_pb_race_rank (track_id, difficulty, best_race_ms),
  KEY idx_pb_lap_rank (track_id, difficulty, best_lap_ms),
  CONSTRAINT fk_pb_player FOREIGN KEY (player_id) REFERENCES players (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS race_results (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_general_ci NOT NULL,
  player_id CHAR(36) CHARACTER SET ascii COLLATE ascii_general_ci NOT NULL,
  track_id VARCHAR(32) NOT NULL,
  car_id VARCHAR(24) NOT NULL,
  difficulty ENUM('rookie', 'pro', 'legend') NOT NULL,
  placement TINYINT UNSIGNED NOT NULL,
  field_size TINYINT UNSIGNED NOT NULL DEFAULT 6,
  total_time_ms INT UNSIGNED NOT NULL,
  best_lap_ms INT UNSIGNED NOT NULL,
  lap_times JSON NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_rr_player_time (player_id, created_at DESC),
  KEY idx_rr_track_time (track_id, difficulty, created_at),
  CONSTRAINT fk_rr_player FOREIGN KEY (player_id) REFERENCES players (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
