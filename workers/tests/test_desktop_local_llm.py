"""Desktop AI privacy: no cloud provider can enter the fallback registry."""

import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "shared"))
from shared.llm import _get_providers  # noqa: E402


class DesktopLocalLlmTest(unittest.TestCase):
    def test_user_model_is_the_only_provider_despite_cloud_credentials(self):
        with patch.dict(os.environ, {"VIRALO_DESKTOP": "1", "VIRALO_LOCAL_MODEL": "my-gguf",
                                  "VIRALO_LOCAL_LLM_URL": "http://127.0.0.1:12345/v1",
                                  "GROQ_API_KEY": "some-cloud-key"}):
            providers = _get_providers()
        self.assertEqual(len(providers), 1)
        self.assertEqual(providers[0]["name"], "local")
        self.assertEqual(providers[0]["model_large"], "my-gguf")
        self.assertEqual(providers[0]["base_url"], "http://127.0.0.1:12345/v1")

    def test_without_model_no_cloud_fallback(self):
        with patch.dict(os.environ, {"VIRALO_DESKTOP": "1", "VIRALO_LOCAL_MODEL": "",
                                  "GROQ_API_KEY": "some-cloud-key"}):
            self.assertEqual(_get_providers(), [])
