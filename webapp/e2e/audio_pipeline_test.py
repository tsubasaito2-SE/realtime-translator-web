"""Capture the browser's exact Deepgram payload and verify it with local Whisper."""

from __future__ import annotations

import json
import math
import os
import subprocess
import sys
import time
import wave
from pathlib import Path

from playwright.sync_api import sync_playwright

WEBAPP = Path(__file__).resolve().parents[1]
REPO = WEBAPP.parent
OUT = WEBAPP / "e2e" / "out"
FIXTURE = REPO / "tests" / "fixtures" / "en_01.wav"
OUTPUT = OUT / "sent_to_deepgram.wav"
PORT = 8766
BASE = f"http://127.0.0.1:{PORT}"


def wav_info(path: Path) -> tuple[int, int]:
  with wave.open(str(path), "rb") as source:
    assert source.getnchannels() == 1
    assert source.getsampwidth() == 2
    return source.getframerate(), source.getnframes()


def write_wav(payload: bytes) -> None:
  OUT.mkdir(parents=True, exist_ok=True)
  with wave.open(str(OUTPUT), "wb") as output:
    output.setnchannels(1)
    output.setsampwidth(2)
    output.setframerate(16000)
    output.writeframes(payload)


def capture() -> tuple[bytes, list[int]]:
  frames: list[bytes] = []
  sizes: list[int] = []
  server = subprocess.Popen(
    [sys.executable, "-m", "http.server", str(PORT), "-d", str(WEBAPP / "dist")],
    stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL,
  )
  try:
    with sync_playwright() as playwright:
      browser = playwright.chromium.launch(
        headless=True,
        args=[
          "--use-fake-ui-for-media-stream",
          "--use-fake-device-for-media-stream",
          f"--use-file-for-fake-audio-capture={FIXTURE}%noloop",
        ],
      )
      page = browser.new_page()

      def websocket_handler(socket) -> None:
        def on_message(message) -> None:
          if isinstance(message, bytes):
            frames.append(message)
            sizes.append(len(message))
          elif "CloseStream" in message:
            socket.close()

        socket.on_message(on_message)

      page.route_web_socket("wss://api.deepgram.com/**", websocket_handler)
      page.goto(BASE, wait_until="networkidle")
      page.evaluate(
        """
        localStorage.setItem('rt.deepgram', 'diagnostic-placeholder');
        localStorage.removeItem('rt.openai');
        const settings = JSON.parse(localStorage.getItem('rt.settings') || '{}');
        Object.assign(settings, { lang: 'en', gainMode: 'auto', source: 'mic' });
        localStorage.setItem('rt.settings', JSON.stringify(settings));
        location.reload();
        """
      )
      page.wait_for_load_state("networkidle")
      page.locator("#btnStart").click()
      _, fixture_samples = wav_info(FIXTURE)
      deadline = time.monotonic() + fixture_samples / 16000 + 3
      while sum(sizes) // 2 < fixture_samples and time.monotonic() < deadline:
        page.wait_for_timeout(50)
      page.locator("#btnStart").click()
      page.wait_for_timeout(200)
      browser.close()
  finally:
    server.terminate()
    server.wait(timeout=5)
  return b"".join(frames), sizes


def whisper() -> str:
  environment = os.environ.copy()
  environment["DOTNET_ROOT"] = str(REPO / ".dotnet")
  environment["RT_DATA_DIR"] = str(REPO / ".appdata")
  command = [
    str(REPO / ".dotnet" / "dotnet.exe"),
    "run",
    "--project",
    "src/RealtimeTranslator.Cli",
    "--",
    "transcribe",
    str(OUTPUT),
    "--model",
    "ggml-small.bin",
  ]
  result = subprocess.run(
    command,
    cwd=REPO,
    env=environment,
    capture_output=True,
    text=True,
    encoding="utf-8",
    timeout=180,
  )
  if result.returncode:
    raise RuntimeError(result.stdout + result.stderr)
  return result.stdout.strip()


def main() -> int:
  payload, sizes = capture()
  if not payload or len(payload) % 2:
    raise AssertionError(f"invalid PCM byte count: {len(payload)}")
  if set(sizes) != {3200}:
    raise AssertionError(f"frames are not 100 ms PCM16: {sorted(set(sizes))}")
  write_wav(payload)
  samples = [int.from_bytes(payload[i:i + 2], "little", signed=True) for i in range(0, len(payload), 2)]
  rms = math.sqrt(sum(sample * sample for sample in samples) / len(samples)) / 32768
  peak = max(abs(sample) for sample in samples) / 32768
  duration = len(payload) / 32000
  transcript = whisper()
  expected = "Good morning everyone, today we will review the budget for 2027."
  recognized = transcript.lower().replace(",", "").replace(".", "")
  required = ["good morning", "budget", "2027"]
  if not all(token in recognized for token in required):
    raise AssertionError(f"Whisper mismatch. expected={expected!r} actual={transcript!r}")
  print(f"PASS frames={len(sizes)} bytes={len(payload)} duration={duration:.2f}s")
  print(f"PASS frame_sizes={sorted(set(sizes))} PCM16_LE=valid RMS={20 * math.log10(rms):.1f}dBFS peak={peak:.3f}")
  print(f"EXPECTED {expected}")
  print(f"WHISPER {transcript}")
  print(f"WAV {OUTPUT}")
  return 0


if __name__ == "__main__":
  raise SystemExit(main())
