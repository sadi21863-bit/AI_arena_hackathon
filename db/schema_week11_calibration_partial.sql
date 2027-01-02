-- Per-call calibration scores, so a retry only makes the missing calls.
-- Additive. runCalibration also creates this table if it is absent.
CREATE TABLE IF NOT EXISTS calibration_partial (
  event_id TEXT NOT NULL,
  judge_name TEXT NOT NULL,
  anchor_label TEXT NOT NULL,
  score REAL NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (event_id, judge_name, anchor_label)
);
