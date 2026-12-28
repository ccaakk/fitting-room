-- 桌宠个人令牌：网页登录后生成，桌宠带 Bearer 访问 /api/pet/*；只存 SHA-256。
CREATE TABLE pet_tokens (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);
CREATE INDEX idx_pet_tokens_user ON pet_tokens(user_id);
