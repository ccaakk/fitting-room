-- 全局设置（所有账号共享），例如托管模式下管理员配置的中转参数。
CREATE TABLE app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
