import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from workers.local_asr import parse_vtt, transcribe


class LocalAsrTest(unittest.TestCase):
    def test_subtitle_cues_produce_monotonic_word_timestamps(self):
        words = parse_vtt("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHello there\n\n00:00:03.000 --> 00:00:03.500\nagain\n")
        self.assertEqual([item[0] for item in words], ["Hello", "there", "again"])
        self.assertEqual(words[0][1], 1.0)
        self.assertEqual(words[1][2], 2.0)
        self.assertEqual(words[2][1:], (3.0, 3.5))


    def test_whisper_cli_uses_local_model_and_writes_captions(self):
        with tempfile.TemporaryDirectory() as directory:
            tmp_path = Path(directory)
            model = tmp_path / "ggml-model.bin"
            model.write_bytes(b"test")
            seen = []

            def fake_run(args, **kwargs):
                seen.append(args)
                if "-ovtt" in args:
                    Path(args[args.index("-of") + 1] + ".vtt").write_text(
                        "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nlocal model\n"
                    )
                return subprocess.CompletedProcess(args, 0, stdout="auto-detected language: en", stderr="")

            with patch.dict(os.environ, {"VIRALO_WHISPER_MODEL": str(model), "VIRALO_WHISPER_CLI": "whisper-cli"}):
                with patch("workers.local_asr.subprocess.run", side_effect=fake_run):
                    words, language = transcribe(str(tmp_path / "clip.mp4"))
            self.assertEqual([word for word, *_ in words], ["local", "model"])
            self.assertEqual(language, "en")
            self.assertEqual(seen[0][0], "ffmpeg")
            self.assertEqual(seen[1][0], "whisper-cli")
            self.assertIn("-tr", seen[1])
            self.assertEqual(seen[1][seen[1].index("-m") + 1], str(model))
