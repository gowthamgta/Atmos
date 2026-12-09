import os
import sys

_PIPELINE_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
_REPO_ROOT = os.path.abspath(os.path.join(_PIPELINE_DIR, ".."))
for _p in (_PIPELINE_DIR, _REPO_ROOT):
    if _p not in sys.path:
        sys.path.insert(0, _p)
