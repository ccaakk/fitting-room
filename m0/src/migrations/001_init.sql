-- 多用户网页端第一版：用户、会话、模特库、衣柜、运行记录（同时是账本）。
-- 所有业务表都带 user_id，仓储查询一律按 user_id 过滤。

CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0,
  must_change_password INTEGER NOT NULL DEFAULT 0,
  disabled_at TEXT,
  monthly_cap_cny REAL,
  created_at TEXT NOT NULL
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);
CREATE INDEX idx_sessions_user ON sessions(user_id);

CREATE TABLE models (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  style TEXT NOT NULL,
  reference_file TEXT NOT NULL DEFAULT '',
  source_pose_id TEXT NOT NULL DEFAULT '',
  preserve_prompt TEXT NOT NULL DEFAULT '',
  created_at TEXT
);
CREATE INDEX idx_models_user ON models(user_id);

CREATE TABLE model_poses (
  model_id TEXT NOT NULL REFERENCES models(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  preset_id TEXT NOT NULL,
  label TEXT NOT NULL,
  file TEXT NOT NULL,
  source INTEGER NOT NULL DEFAULT 0,
  generated INTEGER NOT NULL DEFAULT 0,
  created_at TEXT,
  position INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (model_id, id)
);
CREATE INDEX idx_model_poses_user ON model_poses(user_id, model_id);

CREATE TABLE wardrobe_items (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category TEXT NOT NULL,
  subcategory TEXT NOT NULL,
  brand TEXT,
  model TEXT,
  color TEXT,
  link TEXT,
  notes TEXT,
  images_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT
);
CREATE INDEX idx_wardrobe_user ON wardrobe_items(user_id, created_at);

CREATE TABLE runs (
  run_id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  provider TEXT,
  model TEXT,
  version TEXT,
  status TEXT NOT NULL,
  unit_cost_cny REAL,
  estimated_cost_cny REAL NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  duration_ms INTEGER,
  result_file TEXT,
  error TEXT,
  summary_json TEXT
);
CREATE INDEX idx_runs_user_started ON runs(user_id, started_at);
