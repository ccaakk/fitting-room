"""2.5D 桌宠自动拆层核心：把一张正面全身图 + 视觉几何锚点拆成骨骼部件贴图。"""

from .build import FitError, build_rig

__all__ = ["FitError", "build_rig"]
