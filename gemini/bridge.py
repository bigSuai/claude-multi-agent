"""Thin bridge to the existing Antigravity delegate module (signed-in agy, read-only plan mode).

Commands (JSON on stdout):
  catalog                         -> {"models": [...]}  every versioned gemini model id agy advertises
  usage                           -> {"rows": [[pool, window, remaining_pct, reset_iso], ...]}
  run --model ID --task-file F [--image P] [--video P] [--audio P] [--text-file P]
      [--review-video P] [--timeout N]
"""
import argparse
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

GEMINI_DIR = Path(__file__).parent
sys.path.insert(0, str(GEMINI_DIR))
import delegate as d  # noqa: E402


# 音视频单轮：Gemini 会反复换区间重读素材，每轮越来越慢，到时限前写不出结论（2026-12-22 实测最多 18 次、1500 秒无答复）。
# 所以派单时写明读件预算；真到时限就续接同一会话，只要结论，不再读件。
RESCUE_SECONDS = 600  # 只写结论也要思考：实测 108 秒到 300 秒以上
MEDIA_BUDGET = """

【时间与读件预算】本轮最多约 {minutes} 分钟，到时没写出答复等于白做。
1. 先把每个音视频完整读一遍。
2. 确有疑点时最多再补读一批，可以在这一批里同时读几个短区间。同一区间不要重复读。
3. 然后立刻写最终答复。没来得及核实的归入“待证”，并注明没有复查。"""
RESCUE_PROMPT = ("时间到。不要再读文件，也不要调用任何工具。只根据你已经实际看到和听到的内容，按最初要求的格式现在就写出最终答复。"
                 "没有核实的归入“待证”，没有看到或听到的不要写成结论。")


def rescue(cwd, model, error):
    """Ask the timed-out conversation for its conclusion. Only when every attachment was actually read."""
    staged = getattr(error, "staged", None) or []
    reads = getattr(error, "completed_file_reads", None) or []
    conversation = getattr(error, "conversation_id", None)
    if (not conversation or not staged or len(reads) < len(staged)
            or getattr(error, "selected_model", None) != model or getattr(error, "other_failure", True)):
        raise error
    message = {"event": "user", "message": {"content": RESCUE_PROMPT}}
    try:
        run = d.invoke(["--model", model, "--disable-slash-commands", "--input-format", "stream-json",
                        "--output-format", "stream-json", "--print-timeout", f"{RESCUE_SECONDS}s",
                        "--conversation", conversation],
                       cwd, RESCUE_SECONDS + 30, json.dumps(message, ensure_ascii=False) + "\n", staged)
    except (OSError, subprocess.SubprocessError) as failure:
        raise TimeoutError(f"{error}（续接要结论也失败：{type(failure).__name__}）") from error
    selected, result = None, {}
    for line in run.stdout.splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if event.get("event") == "init":
            selected = event["init"].get("model")
        elif event.get("event") == "result":
            result = event["result"]
    response = (result.get("response") or "").strip()
    # 正常写完的回执没有 finished_reason（1.6.2 实测），带了就说明是被截断或中止的，不当成功
    if (run.returncode or result.get("status") != "SUCCESS" or result.get("error") or selected != model
            or result.get("finished_reason") or result.get("conversation_id") != conversation or not response):
        reason = (result.get("error") or result.get("finished_reason") or run.stderr.strip()[-300:]
                  or ("没有答复" if not response else "模型或会话对不上"))
        raise TimeoutError(f"{error}（续接要结论也失败：{reason}）") from error
    return {"selected_model": selected, "response": response, "usage": result.get("usage", {}),
            "conversation_id": conversation, "completed_file_reads": reads, "rescued_after_timeout": True,
            "warning": "首轮到时限没写完，结论由续接同一会话补出。素材都读过，但细节复查可能不完整。"}


def work_dir():
    root = Path(os.environ.get("MA_TMP") or tempfile.gettempdir()).resolve()
    root.mkdir(parents=True, exist_ok=True)
    return tempfile.TemporaryDirectory(dir=root, prefix="claude-gemini-", ignore_cleanup_errors=True)


def cmd_catalog():
    with work_dir() as tmp:
        ids = d.advertised(Path(tmp))
    # Newest per (family, effort), plus Gemini ids the pattern cannot parse so the router can flag them.
    try:
        models = sorted(v[1] for v in d.catalog(None, ids).values())
    except ValueError:
        models = []  # every name changed: still return the unknown ids so the router can say so
    return {"models": models + sorted(i for i in ids if i.startswith("gemini-") and not d.MODEL.fullmatch(i))}


def cmd_usage():
    with work_dir() as tmp:
        run = d.invoke(["usage"], Path(tmp), 60)
    if run.returncode:
        raise ValueError((run.stderr or run.stdout).strip()[-800:])
    rows = []
    for line in run.stdout.splitlines():
        parts = [p.strip() for p in line.split("\t") if p.strip()]
        if len(parts) == 4 and parts[2].endswith("%"):
            rows.append([parts[0], parts[1], float(parts[2][:-1]), parts[3]])
    return {"rows": rows}


def cmd_run(args):
    prompt = d.read_text(args.task_file)
    for source in args.text_file:
        prompt += f"\n\n--- {Path(source).name} ---\n" + d.read_text(source)
    attachments = [(k, Path(p)) for k in ("image", "video", "audio") for p in getattr(args, k)]
    with work_dir() as tmp:
        cwd = Path(tmp)
        if args.review_video:
            from video_review import review_video
            return review_video(d.delegate, cwd, args.model, prompt, Path(args.review_video).resolve(),
                                attachments, [], [], args.timeout,
                                overview_copy=Path(args.overview_video).resolve() if args.overview_video else None)
        media = any(kind in ("video", "audio") for kind, _ in attachments)
        if media:
            prompt += MEDIA_BUDGET.format(minutes=max(1, args.timeout // 60))
        try:
            return d.delegate(cwd, args.model, prompt, attachments, args.timeout)
        except TimeoutError as error:
            if not media:
                raise
            return rescue(cwd, args.model, error)


def main():
    p = argparse.ArgumentParser()
    p.add_argument("command", choices=["catalog", "usage", "run"])
    p.add_argument("--model")
    p.add_argument("--task-file")
    p.add_argument("--timeout", type=int, default=600)
    p.add_argument("--review-video")
    p.add_argument("--overview-video", help="Compact copy for the first pass of --review-video")
    for k in ("image", "video", "audio", "text-file"):
        p.add_argument(f"--{k}", action="append", default=[])
    a = p.parse_args()
    if a.command == "catalog":
        return cmd_catalog()
    if a.command == "usage":
        return cmd_usage()
    if not (a.model and a.task_file):
        p.error("run needs --model and --task-file")
    return cmd_run(a)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    try:
        print(json.dumps(main(), ensure_ascii=False))
    except Exception as exc:  # report the real error to the router
        print(f"gemini bridge failed: {exc}", file=sys.stderr)
        sys.exit(1)
