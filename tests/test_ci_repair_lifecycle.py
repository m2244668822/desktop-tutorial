import base64
import os
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

from core.encrypted_store import DeviceEncryptionKey, EncryptedStoreError
from desktop_chat_app import DesktopBridge
from tools.agent_memory_manager import AgentMemoryManager
from tools.local_memory_api import LocalMemoryAPI


class CiRepairLifecycleTests(unittest.TestCase):
    def test_empty_memory_result_is_cached(self):
        with tempfile.TemporaryDirectory() as tmp, patch("tools.local_memory_api.ThreeLayerMemory", None):
            source = Path(tmp) / "sample.json"
            source.write_text("[]", encoding="utf-8")
            api = LocalMemoryAPI(tmp, chatgpt_limit=0)
            api.memory_sources = {"sample": source}
            with patch("tools.local_memory_api.json.load", wraps=__import__("json").load) as load:
                self.assertEqual([], api.get_all_conversations())
                self.assertEqual([], api.get_all_conversations())
                self.assertEqual(1, load.call_count)

    def test_expansion_restores_limit_after_failure(self):
        with tempfile.TemporaryDirectory() as tmp, patch("tools.local_memory_api.ThreeLayerMemory", None):
            api = LocalMemoryAPI(tmp, chatgpt_limit=3)
            with patch.object(api, "get_all_conversations", side_effect=[[], RuntimeError("fixture")]):
                with self.assertRaisesRegex(RuntimeError, "fixture"):
                    api.search_conversations("nothing", limit=4, auto_expand=True)
            self.assertEqual(3, api.chatgpt_limit)

    def test_expansion_keeps_limited_cache_and_filters_each_date(self):
        with tempfile.TemporaryDirectory() as tmp, patch("tools.local_memory_api.ThreeLayerMemory", None):
            api = LocalMemoryAPI(tmp, chatgpt_limit=1)
            original = [{"timestamp": "2020-01-01", "content": "old"}]
            def load(refresh=False):
                if refresh:
                    api._memory_cache = [{"timestamp": "2024-01-01", "content": "new"}]
                    return api._memory_cache
                api._memory_cache = original
                return original
            with patch.object(api, "get_all_conversations", side_effect=load):
                result = api.search_conversations("new", start_date="2023-01-01", limit=4)
            self.assertEqual(["new"], [row["content"] for row in result])
            self.assertIs(original, api._memory_cache)
            self.assertEqual(1, api.chatgpt_limit)

    def test_monitor_stops_and_can_restart_without_waiting_for_interval(self):
        bridge = DesktopBridge.__new__(DesktopBridge)
        bridge.workspace = Path("synthetic")
        bridge.monitor_thread = None
        bridge._monitor_stop = threading.Event()
        bridge.monitor_active = False
        bridge.background_interval = 60
        bridge.start_background_monitor()
        first = bridge.monitor_thread
        self.assertTrue(first.is_alive())
        bridge.stop_background_monitor()
        self.assertFalse(first.is_alive())
        bridge.start_background_monitor()
        second = bridge.monitor_thread
        self.assertIsNot(first, second)
        bridge.stop_background_monitor()
        self.assertFalse(second.is_alive())

    def test_autosave_stops_without_waiting_for_interval(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {"TREVOR_DATA_DIR": tmp}):
            manager = AgentMemoryManager(tmp, auto_save=True, encrypt_at_rest=False)
            thread = manager._save_thread
            try:
                self.assertTrue(thread.is_alive())
                manager.stop_auto_save()
                self.assertFalse(thread.is_alive())
                manager.stop_auto_save()
            finally:
                manager.stop_auto_save()

    def test_close_flushes_pending_synthetic_memory(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {"TREVOR_DATA_DIR": tmp}):
            manager = AgentMemoryManager(tmp, auto_save=True, encrypt_at_rest=False)
            try:
                manager.save_conversation("test", "synthetic question", "synthetic answer")
                manager.close()
                self.assertFalse(manager._save_thread.is_alive())
                self.assertTrue(manager.conversation_file.is_file())
                self.assertFalse(manager.get_save_status()["dirty"])
            finally:
                manager.stop_auto_save()

    def test_fixed_zero_key_is_rejected(self):
        value = base64.b64encode(bytes(32)).decode("ascii")
        with patch.dict(os.environ, {"TREVOR_MEMORY_KEY_B64": value}, clear=True):
            with self.assertRaisesRegex(EncryptedStoreError, "synthetic_test_key_not_allowed"):
                DeviceEncryptionKey().get_or_create()
            os.environ["TREVOR_MEMORY_KEY_B64"] = base64.b64encode(bytes(range(32))).decode("ascii")
            self.assertEqual(bytes(range(32)), DeviceEncryptionKey().get_or_create())
        with self.assertRaisesRegex(EncryptedStoreError, "synthetic_test_key_not_allowed"):
            with patch.dict(os.environ, {}, clear=True):
                DeviceEncryptionKey._decode(value)


if __name__ == "__main__":
    unittest.main()
