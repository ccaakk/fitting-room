#!/usr/bin/env python3
"""把一组人物帧抠成透明背景 PNG（桌宠皮肤导出用，不属于 momoyu 运行依赖）。

先安装一次本地抠图环境（模型会在首次使用时下载）：
    python -m pip install "rembg[cpu]"

用法由 export-pet-skin.ts 调用，也可以手工执行：
    python matte_pet_frames.py --input-dir in --output-dir out
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="批量抠人物图，输出同名 RGBA PNG")
    parser.add_argument("--input-dir", required=True, help="待抠 PNG 所在目录")
    parser.add_argument("--output-dir", required=True, help="透明 PNG 输出目录")
    parser.add_argument(
        "--model",
        default="u2net_human_seg",
        help="rembg 模型名，默认 u2net_human_seg（人物分割）",
    )
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    try:
        from rembg import new_session, remove
    except ImportError:
        print(
            '缺少 rembg。请先执行：python -m pip install "rembg[cpu]"',
            file=sys.stderr,
        )
        return 2

    input_dir = Path(args.input_dir)
    output_dir = Path(args.output_dir)
    inputs = sorted(path for path in input_dir.glob("*.png") if path.is_file())
    if not inputs:
        print(f"输入目录没有 PNG：{input_dir}", file=sys.stderr)
        return 2

    output_dir.mkdir(parents=True, exist_ok=True)
    print(f"加载抠图模型 {args.model}（首次使用会下载模型）……", file=sys.stderr)
    session = new_session(args.model)
    for index, path in enumerate(inputs, start=1):
        print(f"[{index}/{len(inputs)}] 抠图 {path.name}", file=sys.stderr)
        result = remove(path.read_bytes(), session=session)
        (output_dir / path.name).write_bytes(result)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
