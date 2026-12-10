"""MCP clip tools forward requests to the local video service."""

import os
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock, MagicMock, patch

os.environ.setdefault("DATABASE_URL", "postgresql+asyncpg://test:test@127.0.0.1/test")
os.environ.setdefault("REDIS_URL", "redis://127.0.0.1:6379/0")
os.environ.setdefault("RABBITMQ_URL", "amqp://test:test@127.0.0.1:5672//")
os.environ.setdefault("SECRET_KEY", "desktop-test-secret")

from mcp_svc.tools.clips import VIDEO_SVC_BASE, get_clip, list_clips


class ClipsToolTest(IsolatedAsyncioTestCase):
    async def test_list_clips(self):
        response = MagicMock()
        response.json.return_value = [{"id": "clip1", "title": "Test Clip"}]
        with patch("mcp_svc.tools.clips.ServiceClient") as client_cls:
            client = client_cls.return_value
            client.get = AsyncMock(return_value=response)
            result = await list_clips("token", "video123")
            self.assertEqual(result, [{"id": "clip1", "title": "Test Clip"}])
            client_cls.assert_called_once_with("token")
            client.get.assert_awaited_once_with(VIDEO_SVC_BASE, "/videos/video123/clips")

    async def test_get_clip(self):
        response = MagicMock()
        response.json.return_value = {"id": "clip1"}
        with patch("mcp_svc.tools.clips.ServiceClient") as client_cls:
            client = client_cls.return_value
            client.get = AsyncMock(return_value=response)
            result = await get_clip("token", "clip1")
            self.assertEqual(result, {"id": "clip1"})
            client.get.assert_awaited_once_with(VIDEO_SVC_BASE, "/clips/clip1")
