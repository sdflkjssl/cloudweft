"""Compatibility binding to the shared Python CloudWeft client."""
from pathlib import Path
import sys

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"shared/python"))
from cloudweft_core.bridge import BASE, DAV, Bridge, Entry  # noqa: F401,E402
