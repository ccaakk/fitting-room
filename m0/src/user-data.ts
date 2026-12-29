import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { loadAssets } from './assets.ts';
import type { Db } from './db.ts';
import { transaction } from './db.ts';
import { parseGarmentAttributes, type GarmentAttributes } from './garment-attributes.ts';
import {
  BUILTIN_POSES_FILE,
  ModelStore,
  sanitizeModelGender,
  type ModelPersistence,
  type ModelPose,
  type ModelProfile,
} from './models.ts';
import type { AssetMap, Category } from './types.ts';
import {
  restoreWardrobeItem,
  WardrobeStore,
  type WardrobeItem,
  type WardrobePersistence,
  type WardrobeSlot,
} from './wardrobe.ts';

/** 单个用户在 DATA_DIR 下的目录布局。元数据在 SQLite，图片和运行产物在这些目录里。 */
export interface UserPaths {
  root: string;
  modelsDir: string;
  wardrobeDir: string;
  runsDir: string;
  uploadsDir: string;
  setsDir: string;
  petsDir: string;
}

export function userPaths(dataDir: string, userId: number): UserPaths {
  const root = join(dataDir, 'users', String(userId));
  return {
    root,
    modelsDir: join(root, 'models'),
    wardrobeDir: join(root, 'wardrobe'),
    runsDir: join(root, 'runs'),
    uploadsDir: join(root, 'runs', 'uploads'),
    setsDir: join(root, 'sets'),
    petsDir: join(root, 'pets'),
  };
}

/** 删除用户在 DATA_DIR 下的全部文件；数据库行由调用方先删。 */
export function deleteUserData(dataDir: string, userId: number): void {
  rmSync(userPaths(dataDir, userId).root, { recursive: true, force: true });
}

interface ModelRow {
  id: string;
  name: string;
  style: string;
  gender: string;
  reference_file: string;
  source_pose_id: string;
  preserve_prompt: string;
  created_at: string | null;
}

interface PoseRow {
  model_id: string;
  id: string;
  preset_id: string;
  label: string;
  file: string;
  source: number;
  generated: number;
  created_at: string | null;
  custom_prompt: string | null;
}

/** 自定义模特元数据 → SQLite（按 user_id 隔离）。整表替换，个位数用户的量级足够。 */
export function dbModelPersistence(db: Db, userId: number): ModelPersistence {
  return {
    loadCustom(): ModelProfile[] {
      const modelRows = db
        .prepare(
          `SELECT id, name, style, gender, reference_file, source_pose_id, preserve_prompt, created_at
           FROM models WHERE user_id = ? ORDER BY created_at, id`,
        )
        .all(userId) as unknown as ModelRow[];
      const poseRows = db
        .prepare(
          `SELECT model_id, id, preset_id, label, file, source, generated, created_at, custom_prompt
           FROM model_poses WHERE user_id = ? ORDER BY model_id, position`,
        )
        .all(userId) as unknown as PoseRow[];
      const posesByModel = new Map<string, ModelPose[]>();
      for (const row of poseRows) {
        const pose: ModelPose = {
          id: row.id,
          presetId: row.preset_id,
          label: row.label,
          file: row.file,
          createdAt: row.created_at ?? undefined,
          source: Boolean(row.source),
          generated: Boolean(row.generated),
          ...(row.custom_prompt ? { customPrompt: row.custom_prompt } : {}),
        };
        const list = posesByModel.get(row.model_id) ?? [];
        list.push(pose);
        posesByModel.set(row.model_id, list);
      }
      return modelRows.map((row) => {
        const gender = sanitizeModelGender(row.gender);
        return {
          id: row.id,
          name: row.name,
          builtin: false,
          style: row.style === 'studio' ? 'studio' : 'original',
          ...(gender ? { gender } : {}),
          createdAt: row.created_at ?? undefined,
          referenceFile: row.reference_file,
          sourcePoseId: row.source_pose_id,
          preservePrompt: row.preserve_prompt,
          poses: posesByModel.get(row.id) ?? [],
        };
      });
    },

    saveCustom(models: ModelProfile[]): void {
      transaction(db, () => {
        // model_poses 通过外键级联删除。
        db.prepare('DELETE FROM models WHERE user_id = ?').run(userId);
        const insertModel = db.prepare(
          `INSERT INTO models (id, user_id, name, style, gender, reference_file, source_pose_id, preserve_prompt, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const insertPose = db.prepare(
          `INSERT INTO model_poses (model_id, id, user_id, preset_id, label, file, source, generated, created_at, custom_prompt, position)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const model of models) {
          insertModel.run(
            model.id,
            userId,
            model.name,
            model.style,
            model.gender ?? '',
            model.referenceFile,
            model.sourcePoseId,
            model.preservePrompt,
            model.createdAt ?? null,
          );
          model.poses.forEach((pose, index) => {
            insertPose.run(
              model.id,
              pose.id,
              userId,
              pose.presetId,
              pose.label,
              pose.file,
              pose.source ? 1 : 0,
              pose.generated ? 1 : 0,
              pose.createdAt ?? null,
              pose.customPrompt ?? '',
              index,
            );
          });
        }
      });
    },
  };
}

interface WardrobeRow {
  id: string;
  category: string;
  subcategory: string;
  brand: string | null;
  model: string | null;
  color: string | null;
  link: string | null;
  notes: string | null;
  images_json: string;
  variants_json: string | null;
  garment_attributes_json: string | null;
  front_shape_text: string | null;
  expires_at: string | null;
  created_at: string;
  updated_at: string | null;
}

function parseStoredGarmentAttributes(value: string | null): GarmentAttributes | undefined {
  if (!value) return undefined;
  try {
    return parseGarmentAttributes(JSON.parse(value));
  } catch {
    return undefined;
  }
}

/** 衣柜元数据 → SQLite（按 user_id 隔离）。 */
export function dbWardrobePersistence(db: Db, userId: number): WardrobePersistence {
  return {
    load(): WardrobeItem[] {
      const rows = db
        .prepare(
          `SELECT id, category, subcategory, brand, model, color, link, notes, images_json, variants_json, garment_attributes_json, front_shape_text, expires_at, created_at, updated_at
           FROM wardrobe_items WHERE user_id = ? ORDER BY created_at, id`,
        )
        .all(userId) as unknown as WardrobeRow[];
      return rows.map((row) => {
        const legacy = {
          id: row.id,
          category: row.category as Category,
          subcategory: row.subcategory,
          brand: row.brand ?? undefined,
          model: row.model ?? undefined,
          color: row.color ?? undefined,
          link: row.link ?? undefined,
          notes: row.notes ?? undefined,
          garmentAttributes: parseStoredGarmentAttributes(row.garment_attributes_json),
          frontShapeText: row.front_shape_text ?? undefined,
          images: JSON.parse(row.images_json) as Partial<Record<WardrobeSlot, string>>,
          ...(row.expires_at ? { expiresAt: row.expires_at } : {}),
          createdAt: row.created_at,
          updatedAt: row.updated_at ?? undefined,
        };
        return restoreWardrobeItem(
          row.variants_json === null ? legacy : { ...legacy, variants: JSON.parse(row.variants_json) as unknown },
        );
      });
    },

    save(items: WardrobeItem[]): void {
      transaction(db, () => {
        db.prepare('DELETE FROM wardrobe_items WHERE user_id = ?').run(userId);
        const insert = db.prepare(
          `INSERT INTO wardrobe_items (id, user_id, category, subcategory, brand, model, color, link, notes, images_json, variants_json, garment_attributes_json, front_shape_text, expires_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const rawItem of items) {
          // 旧导入脚本可能直接构造旧格式条目；落库前统一补出唯一的 main 变体。
          const item = restoreWardrobeItem(rawItem);
          insert.run(
            item.id,
            userId,
            item.category,
            item.subcategory,
            item.brand ?? null,
            item.model ?? null,
            item.color ?? null,
            item.link ?? null,
            item.notes ?? null,
            JSON.stringify(item.images),
            JSON.stringify(item.variants),
            item.garmentAttributes ? JSON.stringify(item.garmentAttributes) : null,
            item.frontShapeText ?? null,
            item.expiresAt ?? null,
            item.createdAt,
            item.updatedAt ?? null,
          );
        }
      });
    },
  };
}

export function createUserModelStore(
  db: Db,
  dataDir: string,
  userId: number,
  assets: AssetMap = loadAssets(),
  builtinManifestFile: string | null = BUILTIN_POSES_FILE,
): ModelStore {
  const paths = userPaths(dataDir, userId);
  return new ModelStore(paths.modelsDir, assets, builtinManifestFile, dbModelPersistence(db, userId));
}

export function createUserWardrobeStore(db: Db, dataDir: string, userId: number): WardrobeStore {
  const paths = userPaths(dataDir, userId);
  return new WardrobeStore(paths.wardrobeDir, dbWardrobePersistence(db, userId));
}
