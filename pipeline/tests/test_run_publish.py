"""run.py publishes only the variables that have data: a source with no 800 hPa level must not get an empty 800 hPa picture
(the app builds that level from the ones either side, but only when the manifest does not list it)."""
import json
import os
import sys
from datetime import datetime, timezone

import numpy as np
import pytest

import run as R
from fetch_regular import Grid

GRID = Grid(10.0, 10.3, 78.0, 78.4, 0.1, "test-domain")        # 4 rows by 5 columns
RUN = datetime(2026, 10, 13, 0, tzinfo=timezone.utc)
SHAPE = (GRID.ny, GRID.nx)


def field(value: float) -> np.ndarray:
    return np.full(SHAPE, value, np.float32)


class FakeModel:
    """A model whose source has the 850 and 700 hPa levels but no 800 hPa, and no rain at the analysis hour."""
    MODEL_ID = "fake"
    LABEL = "Fake"
    RUN_HOURS = (0,)
    STEP_HOURS = [0, 3]
    UNAVAILABLE_VARS: frozenset[str] = frozenset()
    PRECIP_NOTE = "mm/h"
    GRID = GRID

    def latest_run(self):
        return RUN

    def precip_window_hours(self, h):
        return 3

    def read_step(self, run, h, workdir=None):
        raw = {
            "temperature_2m": field(30), "dew_point_2m": field(20),
            "wind_u_component_10m": field(2), "wind_v_component_10m": field(1), "wind_gusts_10m": field(6),
            "pressure_msl": field(101300), "precipitation": field(np.nan if h == 0 else 0.6), "cloud_cover": field(40),
            "cape": field(300), "total_column_integrated_water_vapour": field(45),
        }
        for lvl, (u, t) in {850: (8, 19), 700: (12, 9)}.items():
            raw[f"wind_u_component_{lvl}hPa"] = field(u)
            raw[f"wind_v_component_{lvl}hPa"] = field(-u / 2)
            raw[f"temperature_{lvl}hPa"] = field(t)
        return raw


@pytest.fixture
def published(tmp_path, monkeypatch):
    monkeypatch.setitem(R.MODELS, "fake", FakeModel())
    monkeypatch.setattr(sys, "argv", ["run.py", "--model", "fake", "--out", str(tmp_path), "--force"])
    assert R.main() == 0
    run_dir = tmp_path / "fake" / "20261013T00Z"
    return run_dir, json.loads((run_dir / "manifest.json").read_text())


def test_a_level_the_source_does_not_have_is_neither_listed_nor_written(published):
    run_dir, manifest = published
    for vid in ("u800", "v800", "t800", "gh800", "u925"):
        assert vid not in manifest["vars"], vid
        assert not (run_dir / vid).exists(), vid


def test_a_level_it_has_is_published_with_a_picture_for_every_step(published):
    run_dir, manifest = published
    for vid in ("u850", "v700", "t850", "vo850"):
        assert vid in manifest["vars"], vid
        assert sorted(p.name for p in (run_dir / vid).iterdir()) == ["000.png", "003.png"], vid


def test_a_variable_that_lacks_only_some_steps_stays(published):
    """Rain has no value at the analysis hour: its picture there says "no data", and the app expects a picture for every step."""
    run_dir, manifest = published
    assert "precip" in manifest["vars"]
    assert sorted(p.name for p in (run_dir / "precip").iterdir()) == ["000.png", "003.png"]


def test_the_variables_made_across_steps_are_not_judged_by_their_steps(published):
    run_dir, manifest = published
    for vid in ("rain24", "raintot"):
        assert vid in manifest["vars"], vid
        assert (run_dir / vid).is_dir(), vid


def test_day1_high_resolution_is_preserved_in_derived_accumulations(tmp_path, monkeypatch):
    from encode import decode_field

    grid_lo = Grid(10.0, 10.5, 78.0, 78.5, 0.25, "test-domain")   # 3x3 coarse (h > 24)
    grid_hi = Grid(10.0, 10.5, 78.0, 78.5, 0.1, "test-domain")    # 6x6 fine (h <= 24)

    class MixedModel(FakeModel):
        MODEL_ID = "mixed"
        STEP_HOURS = [0, 24, 48]
        GRID = grid_lo

        def step_grid(self, h):
            return grid_hi if h <= 24 else grid_lo

        def read_step(self, run, h, workdir=None):
            g = self.step_grid(h)
            arr = np.zeros((g.ny, g.nx), np.float32)
            # checker peak inside day-1 fine grid at center pixel (2, 2)
            t2m = np.full((g.ny, g.nx), 25.0, np.float32)
            if h == 0:
                t2m[2, 2] = 40.0
            elif h == 24:
                arr[2, 2] = 10.0
            raw = {
                "temperature_2m": t2m, "dew_point_2m": t2m - 5,
                "wind_u_component_10m": arr, "wind_v_component_10m": arr, "wind_gusts_10m": arr + 2,
                "pressure_msl": arr + 101300, "precipitation": arr, "cloud_cover": arr + 10,
                "cape": arr, "total_column_integrated_water_vapour": arr + 30,
            }
            return raw

    monkeypatch.setitem(R.MODELS, "mixed", MixedModel())
    monkeypatch.setattr(sys, "argv", ["run.py", "--model", "mixed", "--out", str(tmp_path), "--force"])
    assert R.main() == 0
    run_dir = tmp_path / "mixed" / "20261013T00Z"

    # raintot at h=24 and tmax24 at h=0 must keep the native 6x6 shape and sharp 40°C peak
    tmax_arr = decode_field((run_dir / "tmax24" / "000.png").read_bytes(), R.C.VARS["tmax24"].lo, R.C.VARS["tmax24"].hi)
    assert tmax_arr.shape == (grid_hi.ny, grid_hi.nx)
    assert tmax_arr[2, 2] > 38.0
    assert (run_dir / "rain24" / "000.png").exists()
    assert (run_dir / "raintot" / "024.png").exists()

