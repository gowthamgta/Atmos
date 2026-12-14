"""Download hourly IFS .om files from Open-Meteo's public bucket and cut out the India window."""
from __future__ import annotations
import os, tempfile, threading
from datetime import datetime, timedelta, timezone
import numpy as np
import omfiles
import requests
from config import BUCKET_URL, LATEST_URL, IFS_DOMAIN, IFS_LAT_MAX, IFS_LAT_MIN, IFS_LON_MAX, IFS_LON_MIN, IFS_NX, IFS_NY, SOURCE_VARS, STEP_DEG
from net import download
import fetch_regular
from derive import LEVEL_RAW_KEYS, unavailable_for
from o1280 import OFFSETS, band_rows, regrid_band

MODEL_ID = "ecmwf_ifs"
LABEL = "ECMWF IFS"
RUN_HOURS = (0, 6, 12, 18)                 # all four cycles
STEP_HOURS = list(range(0, 145, 3))       # 3-hourly to +144 h (6 days)
# IFS precipitation is mm in the preceding hour up to +90 h, then mm in the preceding 3 h (verified against
# Open-Meteo's hourly API, which divides the 3 h totals by 3). We publish mm/h throughout.
PRECIP_NOTE = "mm/h: rain in the hour before the valid time (<= +90 h) or the mean rate over the 3 h before it (> +90 h)"

# the 9 km surface file plus every pressure-level field from the 0.25 degree IFS dataset (see _levels_aloft)
PROVIDES = frozenset(SOURCE_VARS) | frozenset(LEVEL_RAW_KEYS)
UNAVAILABLE_VARS: frozenset[str] = unavailable_for(PROVIDES)
_ifs025_bbox: tuple[float, float, float, float] | None = None
# Bump when the way a run is built changes so that a run already live under the old way is rebuilt: v2 = the pressure levels
# are published only with the 0.25 degree data (a run that went out with empty levels is rebuilt); v3 = the 250 hPa level and vertical velocity;
# v4 = the airport correction of temperature and humidity (correction.py) is applied, so a run built without it is built again;
# v5 = dew point and feels-like follow the corrected values, and the rain is scaled to the Tamil Nadu gauges on land near them;
# v6 = the airport temperature and humidity corrections are off (no airport passed the rules over the 16-day check), and the sea is never corrected.
# v7 = the total-rain-so-far layer (raintot); v8 = the IMD rain category layer (extreme).
LIVE_FORMAT = 8
# Steps whose pressure levels could not be read in this process. A run with any of them is published as incomplete, so the
# next scheduled run builds it again (see run.py) instead of the empty levels staying live for twelve hours.
_STATE_LOCK = threading.Lock()
_level_gaps: set[int] = set()
_level_error = ""       # the first reason a step's levels could not be read (published in latest.json, for diagnosis)


def precip_window_hours(step_h: int) -> int:
    """Hours covered by the source precipitation value at this forecast hour."""
    return 3 if step_h > 90 else 1


NX, NY = IFS_NX, IFS_NY
LATS = IFS_LAT_MAX - STEP_DEG * np.arange(NY)
LONS = IFS_LON_MIN + STEP_DEG * np.arange(NX)
R0, R1 = band_rows(IFS_LAT_MIN, IFS_LAT_MAX)
# the output grid of this model (its manifest and live-run check; see run.py)
GRID = fetch_regular.Grid(IFS_LAT_MIN, IFS_LAT_MAX, IFS_LON_MIN, IFS_LON_MAX, STEP_DEG, IFS_DOMAIN)
A, B = int(OFFSETS[R0]), int(OFFSETS[R1])


def latest_run() -> datetime:
    """Reference time of the newest fully published run of the hours this model uses (RUN_HOURS).

    ECMWF IFS 0.25-degree pressure levels (ecmwf_ifs025) often finish 15-45 min after the 9 km surface dataset.
    If the newest cycle lacks pressure levels yet (or is still uploading), fall back through up to 3 prior cycles so
    scheduled updates never stall waiting when a complete recent cycle is available.
    """
    j = requests.get(LATEST_URL, timeout=30).json()
    ref_raw = j.get("reference_time")
    if not j.get("completed") and not ref_raw:
        raise RuntimeError("latest run is still in progress")
    run = datetime.strptime(ref_raw, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
    while run.hour not in RUN_HOURS:
        run -= timedelta(hours=1)
    start = run if j.get("completed") else run - timedelta(hours=6)
    for back in range(0, 24, 6):
        cand = start - timedelta(hours=back)
        if cand.hour not in RUN_HOURS:
            continue
        if _levels_published(cand):
            return cand
    if not j.get("completed"):
        raise RuntimeError("latest run is still in progress")
    raise RuntimeError(f"the 0.25 degree pressure-level data of run {run:%Y%m%dT%HZ} is not published yet")


def _levels_published(run: datetime) -> bool:
    """Whether Open-Meteo already has the last step of this run in the 0.25 degree dataset (where the pressure levels are).
    The 9 km surface dataset is published earlier than that one, and a run built before it would have empty levels."""
    try:
        url = fetch_regular.RegularModel.file_url("ecmwf_ifs025", run, STEP_HOURS[-1])
        return requests.head(url, timeout=30).status_code == 200
    except requests.RequestException:
        return False


def incomplete_reason() -> str:
    with _STATE_LOCK:
        return _level_error


def incomplete_steps() -> list[int]:
    """Steps of the run just built whose pressure levels are empty (none when everything was read)."""
    with _STATE_LOCK:
        return sorted(_level_gaps)


def file_url(run: datetime, step_h: int) -> str:
    valid = run + timedelta(hours=step_h)
    return f"{BUCKET_URL}/data_spatial/ecmwf_ifs/{run:%Y/%m/%d/%H}00Z/{valid:%Y-%m-%dT%H}00.om"


def _levels_aloft(run: datetime, step_h: int, tmp: str, target_grid: fetch_regular.Grid = GRID) -> dict[str, np.ndarray]:
    """Pressure-level fields from the 0.25 degree IFS dataset (the 9 km one has surface fields only).

    Best effort: if a step cannot be read the fields are empty (no data), which the app shows as such, rather than failing
    the whole run; the step is noted in `_level_gaps` and the run is then published as incomplete and built again later.
    """
    global _ifs025_bbox
    empty = {name: np.full((target_grid.ny, target_grid.nx), np.nan, np.float32) for name in LEVEL_RAW_KEYS}
    try:
        with _STATE_LOCK:
            bbox = _ifs025_bbox
        if bbox is None:
            bbox = fetch_regular.dataset_info("ecmwf_ifs025").bbox
            with _STATE_LOCK:
                if _ifs025_bbox is None:
                    _ifs025_bbox = bbox
                else:
                    bbox = _ifs025_bbox
        path = os.path.join(tmp, "aloft.om")
        download(fetch_regular.RegularModel.file_url("ecmwf_ifs025", run, step_h), path)
        return fetch_regular.read_dataset_vars(path, list(LEVEL_RAW_KEYS), bbox, target_grid)
    except Exception as e:  # noqa: BLE001 - a missing optional dataset must not stop the run
        print(f"  pressure levels unavailable for +{step_h} h: {e}")
        global _level_error
        with _STATE_LOCK:
            _level_gaps.add(step_h)
            _level_error = _level_error or f"+{step_h} h: {type(e).__name__}: {e}"[:300]
        return empty


def read_step_grid(run: datetime, step_h: int, target_grid: fetch_regular.Grid, workdir: str | None = None) -> dict[str, np.ndarray]:
    """Download one forecast hour of 9 km O1280 IFS + 0.25 deg levels and return {source_var: float32 [ny, nx]} on `target_grid`."""
    lats = target_grid.lats()
    lons = target_grid.lons()
    r0, r1 = band_rows(target_grid.lat_min, target_grid.lat_max)
    a, b = int(OFFSETS[r0]), int(OFFSETS[r1])
    with tempfile.TemporaryDirectory(dir=workdir) as tmp:
        path = os.path.join(tmp, "step.om")
        download(file_url(run, step_h), path)
        reader = omfiles.OmFileReader(path)
        out = {}
        for name in SOURCE_VARS:
            try:
                flat = reader.get_child_by_name(name)[0, a:b]
            except ValueError:  # e.g. gusts, precipitation and CAPE are absent at the analysis hour
                out[name] = np.full((target_grid.ny, target_grid.nx), np.nan, np.float32)
                continue
            out[name] = regrid_band(np.asarray(flat, np.float32), r0, r1, lats, lons)
        del reader
        out.update(_levels_aloft(run, step_h, tmp, target_grid))
        return out


def read_step(run: datetime, step_h: int, workdir: str | None = None) -> dict[str, np.ndarray]:
    """Download one forecast hour, return {source_var: float32 [NY, NX]} on the 0.1-degree grid."""
    return read_step_grid(run, step_h, GRID, workdir=workdir)
