-- 普通用户的桌宠权限：默认关闭，管理员按账号开通；管理员账号始终可用，不依赖此列。
ALTER TABLE users ADD COLUMN can_use_pet INTEGER NOT NULL DEFAULT 0;
