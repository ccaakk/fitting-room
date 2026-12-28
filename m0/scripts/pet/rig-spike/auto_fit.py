#!/usr/bin/env python3
"""Phase 1 自动拆层原型 CLI：把 phase1 运行目录拆成 assets/<skin>/ 原型皮肤。

核心算法在 deploy/rigfit/rigfit（和托管版 worker 共用）；本脚本只负责适配原型目录布局：
读 phase1/latest.json（或 run 目录）→ 调 build_rig → 写 assets/<skin>/（含 expr/ 子目录）、
合并 assets/skins.json、写 debug 叠图与 auto_fit_report.json、更新 summary/latest。

用法（在 m0/ 下）：python scripts/pet/rig-spike/auto_fit.py [--run phase1/latest.json] [--skin ai-dress]
"""

from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime
from pathlib import Path

_ROOT = Path(__file__).resolve().parents[3]
_RIGFIT_DIR = _ROOT / "deploy" / "rigfit"
if str(_RIGFIT_DIR) not in sys.path:
    sys.path.insert(0, str(_RIGFIT_DIR))

from rigfit import FitError, build_rig  # noqa: E402
from rigfit.build import PART_ORDER  # noqa: E402
from rigfit.image_ops import save_png  # noqa: E402

ROOT = _ROOT
PHASE1_DIR = ROOT / "scripts" / "pet" / "rig-spike" / "phase1"
ASSETS_DIR = ROOT / "scripts" / "pet" / "rig-spike" / "assets"
DEBUG_DIR = ROOT / "scripts" / "pet" / "rig-spike" / "debug"
TEMPLATE_REL = "./pet-rig-template/template.json"


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--run", default=str(PHASE1_DIR / "latest.json"), help="latest.json 或 run-* 目录")
    parser.add_argument("--skin", default="ai-dress", help="输出皮肤 id")
    parser.add_argument("--name", default="", help="皮肤显示名，默认按服装类型取名")
    return parser.parse_args()


def load_json(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def write_json(path: Path, value: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def rel(path: Path) -> str:
    return path.resolve().relative_to(ROOT.resolve()).as_posix()


def resolve_run(raw: str) -> tuple[Path, Path | None]:
    """返回 (run_dir, latest.json 路径或 None)。raw 可以是 latest.json 文件或 run 目录。"""
    path = Path(raw)
    if not path.is_absolute():
        path = ROOT / path
    if path.is_dir():
        return path, None
    latest = load_json(path)
    run_dir = Path(latest["runDir"])
    if not run_dir.is_absolute():
        run_dir = ROOT / run_dir
    return run_dir, path


def main() -> int:
    args = parse_args()
    run_dir, latest_path = resolve_run(args.run)
    summary_path = run_dir / "summary.json"
    summary = load_json(summary_path)
    selected_file = summary.get("selected", {}).get("file")
    if not selected_file:
        raise SystemExit("summary.json 里没有入选底图")
    selected_path = ROOT / selected_file
    if not selected_path.exists():
        raise SystemExit(f"入选底图不存在：{selected_path}")
    geometry_path = run_dir / "selected" / "geometry.json"
    if not geometry_path.exists():
        raise SystemExit(f"缺少几何锚点：{geometry_path}")
    geometry = load_json(geometry_path)

    expressions: list[tuple[str, bytes]] = []
    for entry in summary.get("expressions", []):
        name = str(entry.get("name", ""))
        file_rel = entry.get("file")
        if not name or not file_rel:
            continue
        expr_path = ROOT / file_rel
        expressions.append((name, expr_path.read_bytes() if expr_path.exists() else b""))

    skin_id = args.skin
    skin_name = args.name or ("AI 藏青连衣裙" if str(geometry.get("garmentType", "")).lower() in ("dress", "skirt") else "AI 白 T 牛仔裤")
    try:
        result = build_rig(
            skin_id=skin_id,
            skin_name=skin_name,
            plate_png=selected_path.read_bytes(),
            geometry=geometry,
            expressions=expressions,
            want_debug=True,
        )
    except FitError as error:
        raise SystemExit(f"自动拆层失败：{error}")

    files: dict[str, bytes] = result["files"]
    skin_dir = ASSETS_DIR / skin_id
    skin_dir.mkdir(parents=True, exist_ok=True)
    for name in PART_ORDER:
        raw = files.get(f"{name}.png")
        if raw is not None:
            (skin_dir / f"{name}.png").write_bytes(raw)

    # 表情贴图：核心用扁平名 expr_<name>_<part>.png；原型目录沿用 expr/<part>_<name>.png。
    expressions_rig: dict[str, dict] = {}
    rig_exprs = result["rig"].get("expressions", {}) if isinstance(result.get("rig"), dict) else {}
    for safe_name, spec in rig_exprs.items():
        textures: dict[str, str] = {}
        for part, flat_name in spec["textures"].items():
            legacy_rel = f"expr/{part}_{safe_name}.png"
            (skin_dir / "expr").mkdir(parents=True, exist_ok=True)
            (skin_dir / legacy_rel).write_bytes(files[flat_name])
            textures[part] = legacy_rel
        expressions_rig[safe_name] = {"textures": textures}

    rig = {
        "id": skin_id,
        "display_name": skin_name,
        "template": TEMPLATE_REL,
        "textures": result["rig"]["textures"],
        "pivots": result["rig"]["pivots"],
        "face": result["rig"]["face"],
        "source": {
            "file": rel(selected_path),
            "kind": "ai-generated-auto-parts",
            "ai_generations": int(summary.get("stats", {}).get("imageCalls", 0)),
            "candidates": int(summary.get("candidateCount", 0)),
            "selectedCandidate": summary.get("selected", {}).get("candidate"),
            "selectedScore": summary.get("selected", {}).get("total"),
            "phase1Run": rel(run_dir),
            "notes": "Phase 1：多次生图选片 + 视觉锚点自动拆层（无按图手工多边形）+ 表情对齐变体。",
        },
    }
    if expressions_rig:
        rig["expressions"] = expressions_rig
    write_json(skin_dir / "rig.json", rig)

    skins_path = ASSETS_DIR / "skins.json"
    skins_doc = load_json(skins_path) if skins_path.exists() else {"default": skin_id, "skins": []}
    skins = [entry for entry in skins_doc.get("skins", []) if entry.get("id") != skin_id]
    skins.append({"id": skin_id, "name": skin_name, "rig": f"{skin_id}/rig.json"})
    if not skins_doc.get("default") or not any(entry.get("id") == skins_doc.get("default") for entry in skins):
        skins_doc["default"] = skin_id
    skins_doc["skins"] = skins
    write_json(skins_path, skins_doc)

    debug = result.get("debug", {})
    overlay_path = DEBUG_DIR / f"auto_fit_overlay_{skin_id}.png"
    preview_path = DEBUG_DIR / f"parts_preview_{skin_id}.png"
    if debug.get("overlay_png"):
        overlay_path.parent.mkdir(parents=True, exist_ok=True)
        overlay_path.write_bytes(debug["overlay_png"])
    if debug.get("parts_preview_png"):
        preview_path.parent.mkdir(parents=True, exist_ok=True)
        preview_path.write_bytes(debug["parts_preview_png"])

    report = dict(result["report"])
    report.update({
        "skin": skin_id,
        "name": skin_name,
        "runDir": rel(run_dir),
        "sourceImage": rel(selected_path),
    })
    report_path = run_dir / "auto_fit_report.json"
    write_json(report_path, report)

    summary["autoFit"] = {
        "skin": skin_id,
        "report": rel(report_path),
        "overlay": rel(overlay_path),
        "expressionsAccepted": sorted(expressions_rig.keys()),
        "expressionsRejected": report.get("expressionsRejected", []),
        "manualTouchups": 0,
    }
    write_json(summary_path, summary)
    if latest_path and latest_path.exists():
        latest = load_json(latest_path)
        latest.update({
            "autoFitSkin": skin_id,
            "autoFitReport": rel(report_path),
            "updatedAt": datetime.now().isoformat(timespec="seconds"),
        })
        write_json(latest_path, latest)

    part_count = sum(1 for name in PART_ORDER if name in result["rig"]["textures"])
    print(f"[{skin_id}] {part_count} 个部件 → {rel(skin_dir)}；表情通过 {sorted(expressions_rig.keys()) or '无'}")
    print(f"[{skin_id}] 报告 → {rel(report_path)}；叠图 → {rel(overlay_path)}")
    if geometry.get("_fallbacks"):
        print(f"[{skin_id}] 几何兜底字段：{', '.join(geometry['_fallbacks'])}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
