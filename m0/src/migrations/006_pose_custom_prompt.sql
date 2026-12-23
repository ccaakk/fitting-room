-- 自定义动作的完整文字描述；空字符串表示内置预设或原图。仅 preset_id='custom' 时非空。
ALTER TABLE model_poses ADD COLUMN custom_prompt TEXT NOT NULL DEFAULT '';
