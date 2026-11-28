from datetime import datetime, timedelta, timezone

from lightsout.build import _laps, lap_times

START = datetime(2025, 7, 6, 14, 0, tzinfo=timezone.utc)


def lap(number, at, duration):
    return {"driver_number": 4, "lap_number": number, "lap_duration": duration,
            "date_start": (START + timedelta(seconds=at)).isoformat() if at is not None else None}


def test_lap_times_line_up_with_lap_starts():
    rows = [lap(3, 190.4, 89.3374), lap(1, 0.0, None), lap(2, 101.2, 89.21)]
    assert _laps(rows, START.timestamp()) == [0.0, 101.2, 190.4]
    assert lap_times(rows) == [None, 89.21, 89.337]


def test_laps_without_a_start_are_left_out_of_both():
    rows = [lap(1, 0.0, 95.0), lap(2, None, 90.0), lap(3, 185.0, 88.5)]
    assert len(_laps(rows, START.timestamp())) == len(lap_times(rows)) == 2
    assert lap_times(rows) == [95.0, 88.5]


def test_final_lap_has_a_time_even_without_a_next_start():
    rows = [lap(1, 0.0, 100.0), lap(2, 100.0, 91.25)]
    assert lap_times(rows)[-1] == 91.25
