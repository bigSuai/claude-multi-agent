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
from urllib.parse import urlsplit

try:
    import winreg
except ImportError:
    winreg = None


PROFILE = Path(os.environ.get("MA_AGY_PROFILE")
               or Path.home() / ".cache" / "claude-multi-agent" / "agy-profile").expanduser().resolve()
ROUTES = Path(__file__).with_name("agy_levels.json")
MODEL = re.compile(r"^gemini-(\d+(?:\.\d+)*)-([a-z][a-z0-9-]*)-(low|medium|high|xhigh|max)$")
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


def catalog(cwd):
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
    models = {}
    for line in run.stdout.splitlines():
        fields = line.split()
        match = MODEL.fullmatch(fields[0]) if fields else None
        if match:
            version, family, effort = match.groups()
            key = family, effort
            candidate = tuple(map(int, version.split("."))), fields[0]
            models[key] = max(candidate, models.get(key, candidate))
    if not models:
        raise ValueError("agy models returned no versioned Gemini model IDs")
    return models


def select_model(config, models, level):
    role, effort = config["levels"][level]
    family = config["families"][role]
    if (family, effort) not in models:
        raise ValueError(f"No advertised {family}/{effort}. Run --models and check {ROUTES.name}.")
    return models[family, effort][1]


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
        raise TimeoutError(
            f"Antigravity CLI reached its {timeout}s print timeout before finishing "
            f"({selected or model}; {read_status})."
        )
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
                      else args.task_file.read_text(encoding="utf-8-sig"))
        if not prompt or not prompt.strip():
            raise ValueError("Empty task brief")
        for source in args.text_file:
            prompt += f"\n\n--- {source.name} ---\n" + source.read_text(encoding="utf-8-sig")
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
