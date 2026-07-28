"""MFA prompt: raises a clear error when unattended, still prompts interactively."""

import io

import pytest

from garmin_sync.garmin import GarminMFARequired, _prompt_mfa


class _FakeStdin(io.StringIO):
    def __init__(self, text: str = "", *, tty: bool):
        super().__init__(text)
        self._tty = tty

    def isatty(self) -> bool:
        return self._tty


def test_non_tty_raises_instead_of_prompting(monkeypatch):
    monkeypatch.setattr("sys.stdin", _FakeStdin(tty=False))
    with pytest.raises(GarminMFARequired):
        _prompt_mfa()


def test_non_tty_message_names_cause_and_fix(monkeypatch):
    monkeypatch.setattr("sys.stdin", _FakeStdin(tty=False))
    with pytest.raises(GarminMFARequired) as excinfo:
        _prompt_mfa()
    message = str(excinfo.value)
    assert "unattended" in message
    assert "garmin-sync" in message
    assert "R2" in message


def test_tty_still_prompts_interactively(monkeypatch):
    monkeypatch.setattr("sys.stdin", _FakeStdin(tty=True))
    monkeypatch.setattr("builtins.input", lambda prompt="": "123456")
    assert _prompt_mfa() == "123456"
