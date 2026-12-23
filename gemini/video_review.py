"""Review a full video, then inspect evidence from localized source windows."""
from array import array
from dataclasses import dataclass
from functools import lru_cache
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import wave

from PIL import Image, ImageDraw, ImageFont


FRAME_TIME = re.compile(r"\bpts_time:(-?[0-9.eE+-]+)")
SHEET_SIZE = 12
MAX_AUTO_CANDIDATES = 6
ORIGINAL_WINDOW = 1.2
EXPANSION_OVERLAP = 0.18


@dataclass
class ReviewSpan:
    start: float
    end: float
    mode: str
    reasons: list[str]
    anchor: float | None = None


OVERVIEW_SCHEMA = {
    "type": "object",
    "properties": {
        "overview": {"type": "string"},
        "candidates": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "start": {"type": "number"},
                    "end": {"type": "number"},
                    "mode": {"type": "string", "enum": ["dense", "original"]},
                    "reason": {"type": "string"},
                    "anchor": {"type": "number"},
                },
                "required": ["start", "end", "mode", "reason"],
            },
        },
    },
    "required": ["overview", "candidates"],
}
FOCUSED_SCHEMA = {
    "type": "object",
    "properties": {
        "findings": {"type": "string"},
        "extend_before": {"type": "boolean"},
        "extend_after": {"type": "boolean"},
    },
    "required": ["findings", "extend_before", "extend_after"],
}


@lru_cache
def resolve_media_executable(name):
    media_bin = os.environ.get("MA_MEDIA_BIN")
    executable = shutil.which(str(Path(media_bin).resolve() / name)) if media_bin else None
    executable = executable or shutil.which(name)
    if not executable:
        raise ValueError(f"{name} not found. Set MA_MEDIA_BIN or add {name} to PATH.")
    target = Path(executable)
    if os.name == "nt" and target.suffix.lower() in {".cmd", ".bat"}:
        # Keep support for wrappers that forward all arguments to a native executable.
        for line in target.read_text(encoding="utf-8-sig").splitlines():
            match = re.fullmatch(r'"([^"]+\.exe)"\s+%\*', line.strip(), re.IGNORECASE)
            if match:
                native = Path(match[1])
                if native.is_absolute() and native.name.lower() == name + ".exe" and native.is_file():
                    return native
        raise ValueError(f"Cannot resolve {name}.exe from {target}. Set MA_MEDIA_BIN to the native binaries.")
    return target


def media_command(executable, arguments, timeout):
    command = [str(resolve_media_executable(executable)), *map(str, arguments)]
    run = subprocess.run(command, stdin=subprocess.DEVNULL, capture_output=True,
                         encoding="utf-8", errors="replace", timeout=timeout,
                         creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    if run.returncode:
        raise ValueError(f"{executable} failed: {run.stderr[-1600:]}")
    return run


def media_info(source, timeout):
    run = media_command("ffprobe", ["-v", "error", "-show_entries",
                                    "format=duration:stream=codec_type,avg_frame_rate",
                                    "-of", "json", source], timeout)
    info = json.loads(run.stdout)
    video = next((stream for stream in info["streams"] if stream["codec_type"] == "video"), None)
    duration = float(info["format"]["duration"])
    if video is None or not math.isfinite(duration) or duration <= 0:
        raise ValueError("Video review requires a video stream with a known positive duration")
    return duration, video.get("avg_frame_rate"), any(s["codec_type"] == "audio" for s in info["streams"])


def review_spans(candidates, explicit, duration):
    spans = []
    for start, end, mode, reason in explicit:
        if not all(math.isfinite(t) for t in (start, end)) or not 0 <= start < end <= duration + 0.001:
            raise ValueError(f"Invalid {mode} span {start}–{end} for a {duration:.3f}s source")
        spans.append(ReviewSpan(start, min(duration, end), mode, [reason]))
    requested = list(spans)
    skipped = []
    for index, item in enumerate(candidates):
        start, end = item["start"], item["end"]
        if (index >= MAX_AUTO_CANDIDATES or not all(math.isfinite(t) for t in (start, end))
                or not 0 <= start <= end <= duration + 0.001):
            skipped.append(item)
            continue
        mode = item["mode"]
        anchor = item.get("anchor")
        if mode != "original" or anchor is None or not start <= anchor <= end:
            anchor = None
        if any(span.mode == mode and span.start <= start <= end <= span.end
               for span in requested):
            continue
        # Retain the earlier padded interval as the maximum expansion range.
        spans.append(ReviewSpan(max(0, start - 0.3), min(duration, end + 1.0),
                                mode, [item["reason"]], anchor))
    merged = []
    for span in sorted(spans, key=lambda x: (x.mode, x.start, x.end)):
        if merged and merged[-1].mode == span.mode and span.start <= merged[-1].end:
            prior = merged[-1]
            prior.end = max(span.end, prior.end)
            prior.reasons.extend(span.reasons)
            # One centered window cannot stand in for distinct anchors or a requested interval.
            if prior.anchor != span.anchor:
                prior.anchor = None
        else:
            merged.append(span)
    return merged, skipped


def inspect_span(span, inspect):
    if span.anchor is None or span.end - span.start <= ORIGINAL_WINDOW + 0.000001:
        step = ORIGINAL_WINDOW if span.mode == "original" else 3.0
        cursor = span.start
        while cursor < span.end - 0.000001:
            stop = min(cursor + step, span.end)
            inspect(cursor, stop, False)
            cursor = stop
        return

    # A coarse integer timestamp can describe a frame anywhere in that second.
    center = span.anchor + (0.3 if float(span.anchor).is_integer() else 0)
    left = round(min(max(span.start, center - 0.55), span.end - ORIGINAL_WINDOW), 6)
    right = round(left + ORIGINAL_WINDOW, 6)
    first = inspect(left, right, True)
    earlier, later = first, first
    while earlier.get("extend_before") and left - span.start > 0.000001:
        end = min(left + EXPANSION_OVERLAP, right)
        left = max(span.start, end - ORIGINAL_WINDOW)
        earlier = inspect(left, end, True)
    while later.get("extend_after") and span.end - right > 0.000001:
        start = max(span.start, right - EXPANSION_OVERLAP)
        right = min(span.end, start + ORIGINAL_WINDOW)
        later = inspect(start, right, True)


def extract_frames(source, folder, start, end, mode, timeout):
    filters = [f"trim=start={start:.6f}:end={end:.6f}"]
    if mode == "dense":
        filters.append(r"select=isnan(prev_selected_t)+gt(floor(t*10+0.00001)\,floor(prev_selected_t*10+0.00001))")
    filters += ["scale=480:320:force_original_aspect_ratio=decrease:force_divisible_by=2",
                "showinfo"]
    # Keep source presentation timestamps after seeking, including for variable frame rate.
    run = media_command("ffmpeg", ["-hide_banner", "-nostdin", "-copyts", "-start_at_zero",
                                   "-ss", f"{start:.6f}", "-i", source, "-map", "0:v:0",
                                   "-vf", ",".join(filters), "-fps_mode", "passthrough",
                                   "-to", f"{end + 0.1:.6f}", "-an", "-q:v", "3",
                                   folder / "frame-%04d.jpg"], timeout)
    times = [float(t) for t in FRAME_TIME.findall(run.stderr)]
    frames = sorted(folder.glob("frame-*.jpg"))
    if (len(times) != len(frames) or not frames
            or any(t < start - 0.001 or t >= end + 0.001 for t in times)):
        raise ValueError("Could not match extracted frames to their source timestamps")
    return frames, times


def evidence_font(size):
    for name in ("consola.ttf", "DejaVuSansMono.ttf"):
        try:
            return ImageFont.truetype(name, size)
        except OSError:
            continue
    return ImageFont.load_default()


def frame_sheets(folder, frames, times):
    paths = []
    font = evidence_font(23)
    for offset in range(0, len(frames), SHEET_SIZE):
        page = frames[offset:offset + SHEET_SIZE]
        sheet = Image.new("RGB", (3 * 490, math.ceil(len(page) / 3) * 360), "white")
        draw = ImageDraw.Draw(sheet)
        for index, frame in enumerate(page, offset):
            row, column = divmod(index - offset, 3)
            x, y = column * 490, row * 360
            with Image.open(frame) as picture:
                sheet.paste(picture, (x + (490 - picture.width) // 2, y))
            draw.text((x + 10, y + 326), f"#{index + 1:02d}  {times[index]:.6f} s",
                      font=font, fill="black")
        path = folder / f"sheet-{len(paths) + 1:02d}.jpg"
        sheet.save(path, quality=93)
        paths.append(path)
    return paths


def audio_evidence(source, folder, start, end, timeout):
    clip = folder / "audio.wav"
    media_command("ffmpeg", ["-v", "error", "-nostdin", "-ss", f"{start:.6f}", "-i", source,
                             "-map", "0:a:0", "-t", f"{end - start:.6f}",
                             "-af", "aresample=24000:async=1:first_pts=0",
                             "-ac", "1", "-c:a", "pcm_s16le", clip], timeout)
    with wave.open(str(clip), "rb") as audio:
        samples = array("h", audio.readframes(audio.getnframes()))
        sample_rate = audio.getframerate()
    if not samples:
        raise ValueError("No audio samples in the review span")
    width, center = 1200, 110
    chart = Image.new("RGB", (width, 265), "white")
    draw = ImageDraw.Draw(chart)
    font = evidence_font(22)
    tick_start = math.ceil(start * 5)
    for tick in range(tick_start, math.ceil(end * 5)):
        time = tick / 5
        x = round((time - start) / (end - start) * (width - 1))
        draw.line((x, 10, x, 214), fill="#d3d3d3")
        draw.text((min(x + 4, width - 85), 223), f"{time:.2f}s", font=font, fill="black")
    for x in range(width):
        a = int(x * (end - start) * sample_rate / width)
        b = int((x + 1) * (end - start) * sample_rate / width)
        level = max(map(abs, samples[a:b]), default=0) / 32768
        size = round(level * 100)
        draw.line((x, center - size, x, center + size), fill="#0d3678")
    waveform = folder / "waveform.png"
    chart.save(waveform)
    peak = max(range(len(samples)), key=lambda i: abs(samples[i]))
    return clip, waveform, round(start + peak / sample_rate, 6) if samples[peak] else None


def inspect_window(send, cwd, source, prompt, model, span, has_audio, timeout, focused=False):
    start, end, mode, reasons = span
    frames, times = extract_frames(source, cwd, start, end, mode, timeout)
    attachments = [("image", p) for p in frame_sheets(cwd, frames, times)]
    peak = None
    if mode == "original" and has_audio:
        audio, waveform, peak = audio_evidence(source, cwd, start, end, timeout)
        attachments.extend([("image", waveform), ("audio", audio)])
    evidence = ("Every original video frame in the time window" if mode == "original"
                else "Source frames sampled at approximately 10 FPS")
    brief = (f"{prompt}\n\nOnly assess {start:.6f}–{end:.6f} seconds using the attached evidence. "
             f"Review reason(s): {json.dumps(reasons, ensure_ascii=False)}. "
             f"{evidence}. Read sheets left to right, top to bottom. Frame labels give original "
             "video times in seconds; do not extrapolate across unseen frames. Report what is observed, "
             "cite the first and last supporting frame labels, and flag uncertainty. "
             "If a waveform is present, use its source-time axis alongside the frame times. "
             "An amplitude peak alone does not establish a word, beat, or onset. Do not claim exact lip sync "
             "without identifying a specific audible cue and its visual counterpart.")
    if focused:
        brief += (" In findings, give the relevant evidence and source labels in at most five lines. "
                  "Set extend_before or extend_after only when the corresponding edge cuts through "
                  "a relevant cue or additional neighboring frames/audio are needed to resolve the "
                  "named event. If only one cue is present and its counterpart is needed, request "
                  "the likely missing side, or both when its direction is unclear. If neither cue "
                  "is visible or audible and the candidate remains unverified, request both. "
                  "Once both cues or both relevant event boundaries are in the evidence, leave both false.")
        if not has_audio:
            brief += (" The source has no audio stream. Report that limit and request more frames "
                      "only for visual cues that need them.")
    receipt = send(cwd, model, brief, attachments, timeout, require_image_reads=True,
                   schema=FOCUSED_SCHEMA if focused else None)
    extensions = {}
    if focused:
        detail = json.loads(receipt["response"])
        receipt["response"] = detail["findings"]
        extensions = {key: detail[key] for key in ("extend_before", "extend_after")}
    return {"start": start, "end": end, "mode": mode, "reasons": reasons,
            "frame_times": times, "audio_peak_seconds": peak, **receipt, **extensions}


def review_video(send, cwd, model, prompt, source, attachments, focus, precision, timeout, *, overview_proxy=False,
                 overview_copy=None):
    duration, fps, has_audio = media_info(source, timeout)
    explicit = [(*span, "dense", "Requested focus") for span in focus]
    explicit += [(*span, "original", "Requested precision review") for span in precision]
    review_spans([], explicit, duration)
    coarse_dir = cwd / "overview"
    coarse_dir.mkdir()
    overview_source = source
    if overview_copy:  # caller already made a compact copy; localized checks below still use the source
        overview_source, overview_proxy = overview_copy, True
    elif overview_proxy or source.suffix.lower() != ".mp4":
        overview_source = cwd / "overview-source.mp4"
        arguments = ["-v", "error", "-nostdin", "-i", source, "-map", "0:v:0",
                     "-map", "0:a:0?", "-c:v", "libx264", "-pix_fmt", "yuv420p",
                     "-fps_mode", "passthrough", "-c:a", "aac"]
        if overview_proxy:
            scale = "scale=w='min(iw,960)':h='min(ih,960)':force_original_aspect_ratio=decrease:force_divisible_by=2"
            arguments += ["-vf", scale, "-preset", "veryfast", "-crf", "25",
                          "-b:a", "83k", "-movflags", "+faststart"]
        media_command("ffmpeg", [*arguments, overview_source], timeout)
    brief = (f"{prompt}\n\nFirst pass: review the full {duration:.3f}s video for content and possible defects. "
             "List up to six localized candidate windows by numeric source seconds. Use mode dense for suspected "
             "visual discontinuities, anatomy or object changes; use original for lip-sync, beat alignment and "
             "frame-accurate checks. If synchronization was requested, identify short representative moments "
             "even when coarse sampling cannot confirm a mismatch. Prefer short windows around changes. "
             "For each original candidate, include an anchor at the most relevant observed visual or "
             "audio cue inside its start/end range, in source seconds. Omit anchor if the cue cannot "
             "be localized or the entire interval must be checked. Use a displayed frame timestamp "
             "when available; otherwise a coarse whole-second anchor is fine. "
             "A rough timestamp may be a point (start equals end). Describe sampling or audio limitations in "
             "the overview. Do not claim that an empty list rules out brief defects.")
    if overview_proxy:
        brief += " The attached overview copy preserves the source timing and audio at a smaller size."
    first_pass = send(coarse_dir, model, brief, [("video", overview_source), *attachments],
                      timeout, schema=OVERVIEW_SCHEMA)
    overview = json.loads(first_pass["response"])
    spans, skipped = review_spans(overview["candidates"], explicit, duration)
    findings = []
    for span in spans:
        def run_window(start, end, focused):
            folder = cwd / f"window-{len(findings) + 1:03d}"
            folder.mkdir()
            try:
                result = inspect_window(send, folder, source, prompt, model,
                                        (start, end, span.mode, span.reasons), has_audio, timeout, focused)
            except (OSError, ValueError, KeyError, subprocess.TimeoutExpired) as error:
                result = {"start": start, "end": end, "mode": span.mode, "reasons": span.reasons, "error": str(error)}
            if focused:
                result.update(anchor_seconds=span.anchor, candidate_start=span.start, candidate_end=span.end)
            findings.append(result)
            return result

        inspect_span(span, run_window)
    return {"selected_model": model, "response": overview["overview"],
            "source_duration_seconds": duration, "source_average_frame_rate": fps,
            "overview_proxy": overview_proxy,
            "overview": {**first_pass, "response": overview["overview"],
                         "candidates": overview["candidates"]},
            "reviewed_windows": findings, "unreviewed_candidates": skipped}
