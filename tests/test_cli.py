import json

from lightsout.cli import backfill_lap_times, with_times


class FakeApi:
    def __init__(self, laps):
        self.laps = laps
        self.calls = []

    def get(self, endpoint, cache=True, **params):
        self.calls.append(endpoint)
        if endpoint == "sessions":
            return [{"session_key": 9001, "date_start": "2025-07-06T14:00:00+00:00", "date_end": "2025-07-06T16:00:00+00:00"}]
        return self.laps


def race(**driver):
    return {"meta": {"slug": "2025-british-grand-prix", "year": 2025, "date": "2025-07-06"},
            "drivers": [{"num": 4, "code": "NOR", "laps": [0.0, 101.2], "pos": [[0, 3]], **driver}]}


def lap(number, duration):
    return {"driver_number": 4, "lap_number": number, "lap_duration": duration, "date_start": f"2025-07-06T14:0{number}:00+00:00"}


def test_with_times_sits_right_after_laps():
    assert list(with_times({"num": 4, "laps": [], "pos": []}, [])) == ["num", "laps", "times", "pos"]


def test_backfill_adds_times_and_skips_races_that_have_them(tmp_path):
    (tmp_path / "2025-british-grand-prix.json").write_text(json.dumps(race()))
    api = FakeApi([lap(1, None), lap(2, 89.3374)])
    assert backfill_lap_times(api, tmp_path) == 1
    saved = json.loads((tmp_path / "2025-british-grand-prix.json").read_text())
    assert saved["drivers"][0]["times"] == [None, 89.337]
    assert backfill_lap_times(api, tmp_path) == 0


def test_backfill_leaves_out_times_that_do_not_line_up(tmp_path):
    (tmp_path / "2025-british-grand-prix.json").write_text(json.dumps(race()))
    backfill_lap_times(FakeApi([lap(1, 95.0)]), tmp_path)
    saved = json.loads((tmp_path / "2025-british-grand-prix.json").read_text())
    assert saved["drivers"][0]["times"] == [None, None]
