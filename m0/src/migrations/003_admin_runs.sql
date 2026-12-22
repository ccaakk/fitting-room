-- 管理员生图记录按开始时间倒序分页；含 run_id 作为同一时间戳的稳定次序。
CREATE INDEX idx_runs_started ON runs(started_at DESC, run_id DESC);
