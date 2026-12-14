from datetime import datetime, timezone

import numpy as np
import requests

import fetch_ifs
import run

RUN = datetime(2026, 10, 7, 0, tzinfo=timezone.utc)


class _Resp:
    def __init__(self, status=200, payload=None):
        self.status_code = status
        self.ok = status == 200
        self._payload = payload or {}

    def json(self):
        return self._payload


def test_a_run_is_not_started_before_the_025_degree_levels_are_published(monkeypatch):
    monkeypatch.setattr(fetch_ifs.requests, "get", lambda *a, **k: _Resp(200, {"completed": True, "reference_time": "2026-10-07T00:00:00Z"}))
    seen = []
    monkeypatch.setattr(fetch_ifs.requests, "head", lambda url, **k: (seen.append(url), _Resp(404))[1])
    try:
        fetch_ifs.latest_run()
        raise AssertionError("should have waited for the levels")
    except RuntimeError as e:
        assert "pressure-level" in str(e)
    assert "ecmwf_ifs025" in seen[0] and "2026-10-13T0000" in seen[0]          # the last step (+144 h) of the 0.25 degree dataset
    monkeypatch.setattr(fetch_ifs.requests, "head", lambda url, **k: _Resp(200))
    assert fetch_ifs.latest_run() == RUN


def test_a_step_whose_levels_cannot_be_read_is_recorded(monkeypatch, tmp_path):
    fetch_ifs._level_gaps.clear()

    def boom(*a, **k):
        raise requests.ConnectionError("down")

    monkeypatch.setattr(fetch_ifs, "download", boom)
    monkeypatch.setattr(fetch_ifs.fetch_regular, "dataset_info", lambda name: type("I", (), {"bbox": (-90, -180, 90, 179.75)})())
    out = fetch_ifs._levels_aloft(RUN, 12, str(tmp_path))
    assert all(np.isnan(v).all() for v in out.values())
    assert fetch_ifs.incomplete_steps() == [12]
    fetch_ifs._level_gaps.clear()


def test_live_run_ignores_incomplete_and_old_format_runs(monkeypatch):
    def serve(payload):
        monkeypatch.setattr(run.requests, "get", lambda *a, **k: _Resp(200, payload))
    serve({"run": "20261007T00Z", "domain": run.C.DOMAIN})
    assert run.live_run("u") == "20261007T00Z"                                  # no format asked for: as before
    assert run.live_run("u", fmt=2) is None                                    # IFS wants format 2: the old live copy is rebuilt
    serve({"run": "20261007T00Z", "format": 2, "domain": run.C.DOMAIN})
    assert run.live_run("u", fmt=2) == "20261007T00Z"
    serve({"run": "20261007T00Z", "format": 2, "domain": run.C.DOMAIN, "complete": False})
    assert run.live_run("u", fmt=2) is None                                    # published with gaps: built again
    assert run.live_run("u") is None
    serve({"run": "20261007T00Z", "format": 2})
    assert run.live_run("u", fmt=2) is None                                    # published for another domain: built again


def test_the_newest_cycle_is_built_all_four_cycles_of_the_day(monkeypatch):
    # every cycle (00Z, 06Z, 12Z, 18Z) is built as soon as it is published
    monkeypatch.setattr(fetch_ifs.requests, "head", lambda url, **k: _Resp(200))
    for hour in (0, 6, 12, 18):
        monkeypatch.setattr(fetch_ifs.requests, "get", lambda *a, h=hour, **k: _Resp(200, {"completed": True, "reference_time": f"2026-10-07T{h:02d}:00:00Z"}))
        assert fetch_ifs.latest_run() == datetime(2026, 10, 7, hour, tzinfo=timezone.utc)


def test_falls_back_to_previous_cycle_when_newest_025_levels_are_not_published_yet(monkeypatch):
    monkeypatch.setattr(fetch_ifs.requests, "get", lambda *a, **k: _Resp(200, {"completed": True, "reference_time": "2026-10-07T06:00:00Z"}))
    # 06Z + 144h = 2026-10-13T0600 -> 404; previous 00Z + 144h = 2026-10-13T0000 -> 200
    monkeypatch.setattr(fetch_ifs.requests, "head", lambda url, **k: _Resp(404 if "2026-10-13T0600" in url else 200))
    assert fetch_ifs.latest_run() == datetime(2026, 10, 7, 0, tzinfo=timezone.utc)
