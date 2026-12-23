"""Delegate one bounded Codex task to the signed-in personal Antigravity CLI."""
import argparse
import json
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlsplit

try:
    import winreg
except ImportError:
    winreg = None


PROFILE = Path(os.environ.get("MA_AGY_PROFILE")
               or Path.home() / ".cache" / "claude-multi-agent" / "agy-profile").expanduser().resolve()
ROUTES = Path(__file__).with_name("agy_levels.json")
# The version is optional: gemini-4-hydrogen-high, gemini-helium-high.
MODEL = re.compile(r"^gemini-(?:(\d+(?:\.\d+)*)-)?([a-z][a-z0-9-]*)-(low|medium|high|xhigh|max)$")
ATTACHMENT_TYPES = {
    "image": {".png", ".jpg", ".jpeg", ".webp"},
    "video": {".mp4"},
    "audio": {".wav"},
}
ENV_KEYS = set("PATH PATHEXT SYSTEMROOT WINDIR COMSPEC TEMP TMP HOME USERPROFILE APPDATA "
               "LOCALAPPDATA HOMEDRIVE HOMEPATH HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY "
               "SSL_CERT_FILE SSL_CERT_DIR".split())


def cli_environment():
    env = {k: v for k, v in os.environ.items() if k.upper() in ENV_KEYS}
    if winreg is not None and not any(k.upper() == "HTTPS_PROXY" for k in env):
        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, "Environment") as key:
                proxy, kind = winreg.QueryValueEx(key, "HTTPS_PROXY")
                if kind == winreg.REG_EXPAND_SZ:
                    proxy = winreg.ExpandEnvironmentStrings(proxy)
        except OSError:
            pass
        else:
            if isinstance(proxy, str) and proxy:
                env["HTTPS_PROXY"] = proxy
    return env


def loopback_proxy_access_denied(env):
    raw = env.get("HTTPS_PROXY", "")
    try:
        proxy = urlsplit(raw if "://" in raw else "//" + raw)
        if proxy.hostname not in {"localhost", "127.0.0.1", "::1"}:
            return False
        with socket.create_connection((proxy.hostname, proxy.port or 80), timeout=2):
            return False
    except PermissionError:
        return True
    except (OSError, ValueError):
        return False


def invoke(args, cwd, timeout, payload=None, allow_read=()):
    cli = shutil.which(os.environ.get("AGY_CLI") or "agy")
    if not cli:
        raise ValueError("Antigravity CLI not found. Set AGY_CLI to the agy executable path or add agy to PATH.")
    env = cli_environment()
    env.update(NO_BROWSER="true", AGY_CLI_HIDE_ACCOUNT_INFO="1", AGY_CLI_DISABLE_AUTO_UPDATE="1")
    settings = {
        "modelProvider": "", "useG1Credits": False, "agentMode": "plan",
        "toolPermission": "request-review" if allow_read else "strict",
        "allowNonWorkspaceAccess": False,
        "permissions": {
            "allow": [f"read_file({p.as_posix()})" for p in allow_read],
            "deny": ["command(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "mcp(*)"],
        },
    }
    return subprocess.run(
        [str(Path(cli).resolve()), "--gemini_dir=" + str(PROFILE), "--settings", json.dumps(settings), *args],
        cwd=cwd, env=env, input=payload or "", capture_output=True, encoding="utf-8",
        timeout=timeout, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )


def read_text(source):
    """UTF-8, then BOM-marked UTF-16, then GB18030. Fail clearly instead of guessing."""
    raw = Path(source).read_bytes()
    encodings = ["utf-16"] if raw[:2] in (b"\xff\xfe", b"\xfe\xff") else ["utf-8-sig", "gb18030"]
    for encoding in encodings:
        try:
            text = raw.decode(encoding)
        except UnicodeDecodeError:
            continue
        if "\0" not in text:
            return text.replace("\r\n", "\n").replace("\r", "\n")
    raise ValueError(f"{Path(source).name} 不是可识别的文本编码（UTF-8 / UTF-16 / GB18030），请先确认文件类型或转码")


def advertised(cwd):
    """Every model id agy lists, including ones this script cannot parse."""
    run = invoke(["models"], cwd, 60)
    if run.returncode:
        diagnostic = (run.stderr or run.stdout).strip().lower()
        if ("timed out waiting for available models" in diagnostic
                or ("eligibility check failed" in diagnostic and diagnostic.endswith(": eof"))):
            run = invoke(["models"], cwd, 60)
    if run.returncode:
        diagnostic = (run.stderr or run.stdout).strip()
        if winreg is not None and "please sign in" in diagnostic.lower() and loopback_proxy_access_denied(cli_environment()):
            raise ValueError("Antigravity reported sign-in required, and Windows denied this runner access "
                             "to the configured loopback proxy. Use the signed-in terminal entry point "
                             "in the current Windows user session.")
        raise ValueError(diagnostic[-1500:])
    return [fields[0] for fields in map(str.split, run.stdout.splitlines()) if fields]


def catalog(cwd, ids=None):
    models = {}
    for model_id in advertised(cwd) if ids is None else ids:
        match = MODEL.fullmatch(model_id)
        if match:
            version, family, effort = match.groups()
            key = family, effort
            # An unversioned id sorts below any numbered release of the same family.
            candidate = tuple(map(int, (version or "0").split("."))), model_id
            models[key] = max(candidate, models.get(key, candidate))
    if not models:
        raise ValueError("agy models returned no recognizable Gemini model IDs")
    return models


def role_families(config, role):
    """A role maps to one family or an ordered preference list. Fallback never changes the effort."""
    value = config["families"][role]
    return [value] if isinstance(value, str) else list(value)


def select_model(config, models, level):
    role, effort = config["levels"][level]
    families = role_families(config, role)
    for family in families:
        if (family, effort) in models:
            return models[family, effort][1]
    raise ValueError(f"No advertised {'/'.join(families)} at {effort}. Run --models and check {ROUTES.name}.")


def delegate(cwd, model, prompt, attachments, timeout, schema=None, require_image_reads=False):
    staged = []
    for index, (kind, source) in enumerate(attachments, 1):
        suffix = source.suffix.lower()
        extensions = ATTACHMENT_TYPES[kind]
        if suffix not in extensions:
            raise ValueError(f"Unsupported {kind} format: {suffix}. Expected {', '.join(sorted(extensions))}.")
        target = cwd / f"{kind}-{index}{suffix}"
        shutil.copyfile(source, target)
        staged.append(target)
    instructions = "Answer this delegated task directly. Return only the requested deliverable. "
    if staged:
        instructions += ("Read the attached files in order with the built-in read_file tool. "
                         "Use the original media. If a file or a requested track is unavailable, report that explicitly. "
                         "Use no other tools.\n")
        instructions += "\n".join("@" + p.name for p in staged)
    else:
        instructions += "Work from the supplied content only. Use no tools."
    message = {"event": "user", "message": {"content": instructions + "\n\n" + prompt}}
    options = ["--model", model, "--disable-slash-commands", "--input-format", "stream-json",
               "--output-format", "stream-json", "--print-timeout", f"{timeout}s"]
    if schema is not None:
        options += ["--json-schema", json.dumps(schema)]
    turn_start = time.monotonic()
    run = invoke(options,
                 cwd, timeout + 30, json.dumps(message, ensure_ascii=False) + "\n", staged)
    selected, result = None, {}
    completed_reads = set()
    for line in run.stdout.splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            if run.returncode:
                continue
            raise
        if event.get("event") == "init":
            selected = event["init"].get("model")
        elif event.get("event") == "step_update":
            step = event["step_update"]
            tool = step.get("tool_info") or {}
            if step.get("state") == "DONE" and tool.get("name") == "read_file":
                path = (tool.get("parameters") or {}).get("Path")
                if isinstance(path, str):
                    completed_reads.add(Path(path).name)
        elif event.get("event") == "result":
            result = event["result"]
    read_receipts = [path.name for path in staged if path.name in completed_reads]
    read_status = f"completed attachments {len(read_receipts)}/{len(staged)}"
    if result.get("finished_reason") == "print_timeout":
        error = TimeoutError(
            f"Antigravity CLI reached its {timeout}s print timeout before finishing "
            f"({selected or model}; {read_status}; wall {time.monotonic()-turn_start:.1f}s). "
            "No final response verified. For a manual short limit, omit --timeout to use the routed default."
        )
        # Facts for callers that may resume the same conversation. This function still never returns a partial reply.
        error.conversation_id = result.get("conversation_id")
        error.staged, error.completed_file_reads = staged, read_receipts
        error.selected_model = selected
        error.other_failure = bool(run.returncode or result.get("error"))
        raise error
    if run.returncode or result.get("status") != "SUCCESS" or result.get("error"):
        diagnostic = run.stderr.strip() or (run.stdout.strip() if not result else "")
        raise ValueError(result.get("error") or diagnostic[-1500:] or "No successful CLI result")
    if selected != model:
        raise ValueError(f"Antigravity CLI requested {model} but selected {selected or 'no model'}")
    response = (result.get("response") or "").strip()
    if not response:
        raise ValueError(f"Antigravity CLI returned an empty response ({selected}; {read_status}).")
    for (kind, source), path in zip(attachments, staged):
        if (kind != "image" or require_image_reads) and path.name not in completed_reads:
            raise ValueError(f"CLI returned no completed read_file event for {source.name}")
    receipt = {"selected_model": selected, "response": response,
               "usage": result.get("usage", {}), "conversation_id": result.get("conversation_id")}
    if staged:
        receipt["completed_file_reads"] = read_receipts
    return receipt


def main():
    config = json.loads(ROUTES.read_text(encoding="utf-8-sig"))
    parser = argparse.ArgumentParser(description=__doc__)
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument("--models", action="store_true", help="Show current routes and advertised families")
    action.add_argument("--task", help="Short task brief")
    action.add_argument("--task-file", type=Path, help="UTF-8 task brief, or - for UTF-8 stdin")
    parser.add_argument("--level", choices=config["levels"], help="Difficulty assessed by Codex")
    parser.add_argument("--text-file", type=Path, action="append", default=[])
    for kind, extensions in ATTACHMENT_TYPES.items():
        parser.add_argument(f"--{kind}", type=Path, action="append", default=[],
                            help="Attach original " + "/".join(sorted(extensions)))
    parser.add_argument("--review-video", type=Path, help="Review a video, then inspect localized evidence")
    parser.add_argument("--overview-proxy", action="store_true",
                        help="Use a compact copy for the first pass and the source for all localized checks")
    parser.add_argument("--focus", nargs=2, type=float, action="append", default=[],
                        metavar=("START", "END"), help="Also inspect this span at about 10 FPS")
    parser.add_argument("--precision", nargs=2, type=float, action="append", default=[],
                        metavar=("START", "END"), help="Also inspect every original frame and the audio of this span")
    parser.add_argument("--timeout", type=int, default=360)
    args = parser.parse_args()
    if not args.models and (not args.level or args.timeout <= 0):
        parser.error("A task requires --level and a positive timeout")
    if (args.focus or args.precision or args.overview_proxy) and not args.review_video:
        parser.error("--focus, --precision and --overview-proxy require --review-video")
    work = Path(os.environ.get("MA_TMP") or tempfile.gettempdir()).resolve()
    work.mkdir(parents=True, exist_ok=True)
    # A lingering Windows file handle must not replace the task result or its original error.
    with tempfile.TemporaryDirectory(dir=work, prefix="codex-gemini-", ignore_cleanup_errors=True) as tmp:
        cwd = Path(tmp)
        models = catalog(cwd)
        if args.models:
            current = {}
            for level in config["levels"]:
                try:
                    current[level] = select_model(config, models, level)
                except ValueError as error:
                    current[level] = str(error)
            return {"routes": current, "available": sorted(v[1] for v in models.values())}
        prompt = args.task
        if args.task_file:
            prompt = (sys.stdin.buffer.read().decode("utf-8-sig") if str(args.task_file) == "-"
                      else read_text(args.task_file))
        if not prompt or not prompt.strip():
            raise ValueError("Empty task brief")
        for source in args.text_file:
            prompt += f"\n\n--- {source.name} ---\n" + read_text(source)
        attachments = [(kind, path) for kind in ATTACHMENT_TYPES for path in getattr(args, kind)]
        model = select_model(config, models, args.level)
        if args.review_video:
            from video_review import review_video
            return review_video(delegate, cwd, model, prompt, args.review_video.resolve(),
                                attachments, args.focus, args.precision, args.timeout,
                                overview_proxy=args.overview_proxy)
        return delegate(cwd, model, prompt, attachments, args.timeout)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    try:
        print(json.dumps(main(), ensure_ascii=False))
    except (OSError, ValueError, KeyError, subprocess.TimeoutExpired) as exc:
        print(f"Gemini delegation failed: {exc}", file=sys.stderr)
        sys.exit(1)
