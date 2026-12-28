"""构建镜像时预取 rembg 的人像分割模型，避免运行期联网。

先试 GitHub 官方发布地址，访问不了再回退 hf-mirror（国内服务器通常能连）；
每个来源下载完成后都校验官方 MD5，不匹配就删掉换下一个。
模型放到 U2NET_HOME/u2net_human_seg.onnx（rembg 2.0.91 的兼容路径）。
"""

from __future__ import annotations

import hashlib
import os
import sys
import time
import urllib.request

MODEL_NAME = "u2net_human_seg.onnx"
EXPECTED_MD5 = "c09ddc2e0104f800e3e1bb4652583d1f"
URLS = [
    "https://github.com/danielgatis/rembg/releases/download/v0.0.0/u2net_human_seg.onnx",
    "https://hf-mirror.com/wei112/ziyong/resolve/main/u2net_human_seg.onnx",
]
HOME = os.environ.get("U2NET_HOME") or "/models"
DEST = os.path.join(HOME, MODEL_NAME)


def md5_of(path: str) -> str:
    digest = hashlib.md5()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def download(url: str, dest: str) -> None:
    request = urllib.request.Request(url, headers={"User-Agent": "fitting-matte-build"})
    with urllib.request.urlopen(request, timeout=60) as response, open(dest, "wb") as out:
        total = 0
        while True:
            chunk = response.read(1024 * 1024)
            if not chunk:
                break
            out.write(chunk)
            total += len(chunk)
    print(f"[fetch-model] downloaded {total} bytes from {url}", flush=True)


def main() -> int:
    if os.path.exists(DEST) and md5_of(DEST) == EXPECTED_MD5:
        print(f"[fetch-model] model already present: {DEST}", flush=True)
        return 0

    os.makedirs(HOME, exist_ok=True)
    partial = DEST + ".part"
    errors = []
    for url in URLS:
        for attempt in range(1, 3):
            try:
                print(f"[fetch-model] trying {url} (attempt {attempt})", flush=True)
                download(url, partial)
                actual = md5_of(partial)
                if actual != EXPECTED_MD5:
                    raise ValueError(f"md5 mismatch: got {actual}, expected {EXPECTED_MD5}")
                os.replace(partial, DEST)
                print(f"[fetch-model] model ready: {DEST}", flush=True)
                return 0
            except Exception as error:  # noqa: BLE001
                errors.append(f"{url} (attempt {attempt}): {error}")
                print(f"[fetch-model] failed: {error}", flush=True)
                try:
                    os.remove(partial)
                except OSError:
                    pass
                time.sleep(min(2 * attempt, 5))
    print("[fetch-model] could not download model:", file=sys.stderr)
    for line in errors:
        print("  " + line, file=sys.stderr)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())