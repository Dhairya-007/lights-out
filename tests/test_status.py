from datetime import datetime, timedelta, timezone

from lightsout.build import status_periods

START = datetime(2024, 5, 26, 13, 3, tzinfo=timezone.utc)


def message(seconds, category, flag, text):
    return {"date": (START + timedelta(seconds=seconds)).isoformat(), "category": category, "flag": flag, "message": text}


def test_red_flag_ends_when_a_standing_restart_starts_the_session():
    rows = [
        message(60, "Flag", "RED", "RED FLAG"),
        message(70, "Flag", "CLEAR", "CLEAR IN TRACK SECTOR 9"),
        message(1900, "Other", None, "RACE WILL RESUME AT 15:44 - STANDING START PROCEDURE"),
        message(2460, "SessionStatus", None, "SESSION STARTED"),
        message(2513, "Other", None, "STANDING START"),
    ]
    assert status_periods(rows, START.timestamp(), 8000) == [{"kind": "RED", "start": 60.0, "end": 2460.0}]


def test_red_flag_still_ends_on_a_green_flag():
    rows = [message(60, "Flag", "RED", "RED FLAG"), message(900, "Flag", "GREEN", "GREEN LIGHT - PIT EXIT OPEN")]
    assert status_periods(rows, START.timestamp(), 8000) == [{"kind": "RED", "start": 60.0, "end": 900.0}]


def test_safety_car_is_not_ended_by_a_session_message():
    rows = [message(100, "SafetyCar", None, "SAFETY CAR DEPLOYED"), message(200, "SessionStatus", None, "SESSION STARTED")]
    assert status_periods(rows, START.timestamp(), 500) == [{"kind": "SC", "start": 100.0, "end": 500.0}]
