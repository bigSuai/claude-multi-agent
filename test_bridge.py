"""gemini/bridge.py 到时续接的离线测试，不联网、不耗额度。运行：python -B test_bridge.py"""
import argparse
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent / "gemini"))
import bridge as b  # noqa: E402

MODEL = "gemini-4-neon-high"


def reply(result, model=MODEL, reads=(), code=0):
    events = [{"event": "init", "init": {"model": model}}]
    events += [{"event": "step_update", "step_update": {"state": "DONE", "tool_info": {
        "name": "read_file", "parameters": {"Path": name}}}} for name in reads]
    events.append({"event": "result", "result": result})
    return argparse.Namespace(returncode=code, stdout="\n".join(map(json.dumps, events)), stderr="")


TIMEOUT = {"finished_reason": "print_timeout", "response": "半句", "conversation_id": "c-1"}
DONE = {"status": "SUCCESS", "response": "结论", "conversation_id": "c-1"}


class Rescue(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        (self.root / "v.mp4").write_bytes(b"x")
        (self.root / "t.md").write_text("看片", encoding="utf-8")

    def run_task(self, replies, video=True):
        args = argparse.Namespace(task_file=str(self.root / "t.md"), text_file=[], image=[], audio=[],
                                  video=[str(self.root / "v.mp4")] if video else [], review_video=None,
                                  model=MODEL, timeout=600)
        with patch.object(b.d, "invoke", side_effect=replies) as call:
            try:
                return b.cmd_run(args), call
            except Exception as error:
                return error, call

    def test_normal_finish_has_budget_and_no_second_call(self):
        out, call = self.run_task([reply(DONE, reads=["video-1.mp4"])])
        self.assertEqual(out["response"], "结论")
        self.assertNotIn("rescued_after_timeout", out)
        self.assertEqual(call.call_count, 1)
        self.assertIn("约 10 分钟", json.loads(call.call_args.args[3])["message"]["content"])

    def test_timeout_resumes_same_conversation(self):
        out, call = self.run_task([reply(TIMEOUT, reads=["video-1.mp4"]), reply(DONE)])
        self.assertTrue(out["rescued_after_timeout"])
        self.assertEqual(out["response"], "结论")
        options = call.call_args.args[0]
        self.assertEqual(options[options.index("--conversation") + 1], "c-1")

    def test_unread_video_is_not_rescued(self):
        out, call = self.run_task([reply(TIMEOUT)])
        self.assertIsInstance(out, TimeoutError)
        self.assertEqual(call.call_count, 1)

    def test_wrong_model_or_other_failure_in_first_turn_is_not_rescued(self):
        for first in (reply(TIMEOUT, model="other", reads=["video-1.mp4"]),
                      reply({**TIMEOUT, "error": "boom"}, reads=["video-1.mp4"]),
                      reply(TIMEOUT, reads=["video-1.mp4"], code=1)):
            out, call = self.run_task([first])
            self.assertIsInstance(out, TimeoutError)
            self.assertEqual(call.call_count, 1)

    def test_second_timeout_or_wrong_model_still_fails(self):
        for second in (reply(TIMEOUT), reply(DONE, model="other"), reply({**DONE, "response": ""}),
                       reply({**DONE, "conversation_id": "c-2"}), reply({"status": "SUCCESS", "response": "结论"}),
                       reply({**DONE, "finished_reason": "max_tokens"}), reply(DONE, code=1)):
            out, _ = self.run_task([reply(TIMEOUT, reads=["video-1.mp4"]), second])
            self.assertIsInstance(out, TimeoutError)
            self.assertIn("续接要结论也失败", str(out))

    def test_text_only_keeps_old_behaviour(self):
        out, call = self.run_task([reply(TIMEOUT)], video=False)
        self.assertIsInstance(out, TimeoutError)
        self.assertEqual(call.call_count, 1)
        self.assertNotIn("读件预算", call.call_args.args[3])


class ReviewVideo(unittest.TestCase):
    def test_compact_copy_is_only_for_the_overview(self):
        try:
            import video_review as v
        except ImportError:
            self.skipTest("Pillow not installed")
        overview = {"overview": "ok", "candidates": [{"start": 1, "end": 2, "mode": "dense", "reason": "cut"}]}
        sent, inspected = [], []

        def send(cwd, model, prompt, attachments, timeout, **options):
            sent.extend(attachments)
            return {"response": json.dumps(overview)}

        def inspect(send, cwd, source, *rest):
            inspected.append(source)
            return {"start": 1, "end": 2, "response": "ok"}

        with tempfile.TemporaryDirectory() as folder, patch.object(v, "media_info", return_value=(5.0, 30.0, True)), \
                patch.object(v, "inspect_window", side_effect=inspect):
            out = v.review_video(send, Path(folder), MODEL, "p", Path("source.mp4"), [], [], [], 60,
                                 overview_copy=Path("small.mp4"))
        self.assertEqual(sent, [("video", Path("small.mp4"))])
        self.assertTrue(inspected and set(inspected) == {Path("source.mp4")})
        self.assertTrue(out["overview_proxy"])


if __name__ == "__main__":
    unittest.main()
