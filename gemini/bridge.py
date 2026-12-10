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
import sys
import tempfile
from pathlib import Path

GEMINI_DIR = Path(__file__).parent
sys.path.insert(0, str(GEMINI_DIR))
import delegate as d  # noqa: E402


def work_dir():
    root = Path(os.environ.get("MA_TMP") or tempfile.gettempdir()).resolve()
    root.mkdir(parents=True, exist_ok=True)
    return tempfile.TemporaryDirectory(dir=root, prefix="claude-gemini-", ignore_cleanup_errors=True)


def cmd_catalog():
    with work_dir() as tmp:
        models = d.catalog(Path(tmp))
    # d.catalog keeps only the newest per (family, effort); that is all the router needs.
    return {"models": sorted(v[1] for v in models.values())}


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
    prompt = Path(args.task_file).read_text(encoding="utf-8-sig")
    for source in args.text_file:
        prompt += f"\n\n--- {Path(source).name} ---\n" + Path(source).read_text(encoding="utf-8-sig")
    attachments = [(k, Path(p)) for k in ("image", "video", "audio") for p in getattr(args, k)]
    with work_dir() as tmp:
        cwd = Path(tmp)
        if args.review_video:
            from video_review import review_video
            return review_video(d.delegate, cwd, args.model, prompt, Path(args.review_video).resolve(),
                                attachments, [], [], args.timeout)
        return d.delegate(cwd, args.model, prompt, attachments, args.timeout)


def main():
    p = argparse.ArgumentParser()
    p.add_argument("command", choices=["catalog", "usage", "run"])
    p.add_argument("--model")
    p.add_argument("--task-file")
    p.add_argument("--timeout", type=int, default=600)
    p.add_argument("--review-video")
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
