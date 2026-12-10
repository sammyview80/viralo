"""Local whisper.cpp transcription for the Docker-free desktop runtime."""

import os
import re
import subprocess
import tempfile
from pathlib import Path


def _timestamp(value: str) -> float:
    parts = value.replace(",", ".").split(":")
    return float(parts[-1]) + 60 * float(parts[-2]) + (3600 * float(parts[-3]) if len(parts) > 2 else 0)


def parse_vtt(content: str) -> list[tuple[str, float, float]]:
    """Convert subtitle cues to approximate word timings for the caption renderer."""
    words = []
    for cue in re.split(r"\n\s*\n", content.replace("\r\n", "\n")):
        lines = cue.strip().splitlines()
        timing = next((line for line in lines if " --> " in line), None)
        if not timing:
            continue
        start, end = timing.split(" --> ", 1)
        try:
            begin = _timestamp(start.strip())
            finish = _timestamp(end.strip().split()[0])
        except (ValueError, IndexError):
            continue
        if finish <= begin:
            continue
        text = " ".join(lines[lines.index(timing) + 1:]).strip()
        tokens = text.split()
        total = sum(len(token) for token in tokens)
        if not total:
            continue
        cursor = begin
        for token in tokens:
            next_time = cursor + (finish - begin) * len(token) / total
            words.append((token, round(cursor, 3), round(next_time, 3)))
            cursor = next_time
    return words


def transcribe(source_path: str, language: str = "auto", translate: bool = True) -> tuple[list[tuple[str, float, float]], str]:
    model = os.environ["VIRALO_WHISPER_MODEL"]
    binary = os.getenv("VIRALO_WHISPER_CLI", "whisper-cli")
    with tempfile.TemporaryDirectory(prefix="viralo-asr-") as temp:
        wav = str(Path(temp) / "audio.wav")
        output = str(Path(temp) / "transcript")
        subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", "-i", source_path,
                        "-vn", "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wav],
                       check=True, capture_output=True, timeout=1200)
        args = [binary, "-m", model, "-f", wav, "-l", language, "-ovtt", "-of", output]
        if translate:
            args.append("-tr")
        result = subprocess.run(args, check=True, capture_output=True, text=True, timeout=3600)
        transcript = Path(output + ".vtt")
        if not transcript.is_file():
            raise RuntimeError(f"whisper.cpp completed without a VTT transcript: {result.stderr[-300:]}")
        detected = re.search(r"auto.detected language:\s*([a-z]{2})\b", result.stdout + result.stderr, re.I)
        return parse_vtt(transcript.read_text(encoding="utf-8")), (detected.group(1) if detected else ("" if language == "auto" else language))
