// Stop 钩子：一轮里做了不少实事、产出了东西，却一次都没委派，就在收尾前拦一下，
// 让 Claude 想清楚要不要派另一个模型独立复核，或者至少说明为什么不派。
// 只拦一次：Claude 回应后再次停止时 stop_hook_active 为 true，直接放行，不会死循环。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DELEGATE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'delegate.mjs');
const MIN_TOOLS = 6; // 本轮成功的工具调用少于这个数，算小活，不拦
const TAIL_BYTES = 8 * 1024 * 1024; // 只读 transcript 末尾这么多，长会话也不慢
const IGNORE = /^(mcp__ccd_turn__update_plan|ToolSearch|TodoWrite|mcp__ccd_session_mgmt__get_usage)$/;
// 算"产出"的工具：写文件、发文件给用户、发布类 MCP 工具（名字以 __publish_xxx / __push_asset / __export 结尾）
const OUTPUT_TOOL = /^(Write|Edit|MultiEdit|NotebookEdit|SendUserFile)$|__(publish_[a-z_]+|push_asset|export)$/;
const SHELL = /^(Bash|PowerShell)$/;
const SHELL_WRITE = /\bgit\s+(commit|push)\b|Set-Content|Out-File|Add-Content|\bcp\s|\bmv\s|\bsed\s+-i|>\s*["']?[\w.\/\\:-]+\.(docx|pptx|xlsx|pdf|md|html|json|py|mjs|js|ts|txt)\b/;
// 是否真的委派过，看两样证据，不从命令文本猜：
// 1) delegate.mjs run 开跑时会往 state/started.jsonl 记一笔（带 Claude 会话 id），本轮开始后有记录就算；
// 2) 直接调 Gemini 静默入口（invoke.mjs/ps1）的：命令确实以它开头，且工具结果里有它的 JSON 回执（completed_file_reads）。
const STARTED = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'state', 'started.jsonl');
function startedSince(session, sinceMs) {
  let lines; try { lines = readTail(STARTED, 256 * 1024); } catch { return false; }
  return lines.some((l) => {
    let r; try { r = JSON.parse(l); } catch { return false; }
    return Date.parse(r.ts) >= sinceMs && (!session || !r.session || r.session === session);
  });
}
// 按引号切词（带空格的路径算一个词），遇到 ; && || | 换行分段；记下段首是否有 PowerShell 调用符 &
function segments(command) {
  const segs = [[]]; let cur = ''; let q = null; let has = false;
  const flush = () => { if (has) segs[segs.length - 1].push(cur); cur = ''; has = false; };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (q) { if (ch === q) q = null; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { q = ch; has = true; continue; }
    if (/\s/.test(ch) && ch !== '\n') { flush(); continue; }
    if (ch === '\n' || ch === ';' || ch === '|' || (ch === '&' && command[i + 1] === '&')) {
      flush(); segs.push([]); if (command[i + 1] === ch) i++; continue;
    }
    cur += ch; has = true;
  }
  flush();
  return segs.filter((s) => s.length).map((s) => (s[0] === '&' ? { call: true, t: s.slice(1) } : { call: false, t: s }));
}
const base = (t) => String(t || '').replace(/^.*[\\/]/, '').toLowerCase();
const INVOKE_MJS = /(?:^|[\\/])gemini-delegate[\\/]+invoke\.mjs$/i;
const INVOKE_PS1 = /(?:^|[\\/])gemini-delegate[\\/]+invoke\.ps1$/i;
const QUERY_ONLY = /^-{1,2}(models|help|h|\?)$/i;
function isGeminiInvoke(command) {
  return segments(command).some(({ call, t }) => {
    const [exe, ...args] = t; const e = base(exe);
    let rest = null;
    if ((e === 'node' || e === 'node.exe') && INVOKE_MJS.test(args[0] || '')) rest = args.slice(1);
    else if (call && INVOKE_PS1.test(exe || '')) rest = args;
    else if (/^(powershell|pwsh)(\.exe)?$/.test(e)) {
      for (let i = 0; i < args.length; i++) {
        if (/^-(command|c|encodedcommand|ec)$/i.test(args[i])) break;
        if (/^-file$/i.test(args[i])) { if (INVOKE_PS1.test(args[i + 1] || '')) rest = args.slice(i + 2); break; }
      }
    }
    return !!rest && !rest.some((x) => QUERY_ONLY.test(x));
  });
}
const resultText = (r) => (typeof r === 'string' ? r : Array.isArray(r) ? r.map((x) => x.text || '').join('\n') : '');

function readTail(file, tailBytes = TAIL_BYTES) {
  const size = fs.statSync(file).size;
  const start = Math.max(0, size - tailBytes);
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n');
    if (start > 0) lines.shift(); // 第一行可能被截断
    return lines;
  } finally { fs.closeSync(fd); }
}

// 用户真正发来的一条消息（不是工具结果、不是系统注入、不是子代理）
function isRealUserPrompt(e) {
  if (e.type !== 'user' || e.isMeta || e.isSidechain || e.isCompactSummary) return false;
  const c = e.message && e.message.content;
  const plain = (t) => !t.startsWith('<') && !t.startsWith('Base directory') && !t.startsWith('This session is being continued');
  if (typeof c === 'string') return plain(c);
  if (!Array.isArray(c) || c.some((b) => b.type === 'tool_result')) return false;
  return c.some((b) => b.type === 'image' || (b.type === 'text' && plain(b.text)));
}

function decodeStdin(buf) {
  // PowerShell 管道有时给 UTF-16LE（前面还可能多一个 UTF-8 BOM）；正常是 UTF-8（可能带 BOM）
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) buf = buf.subarray(3);
  if (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || buf.includes(0))) return buf.toString('utf16le').replace(/^﻿/, '');
  return buf.toString('utf8').replace(/^﻿/, '');
}

// 只拦重要成果：交付/发布、文档成品、git 提交推送、规则与配置、较大的代码或文字改动。临时目录里的不算。
const TEMP = /[\\/](te?mp|var[\\/]folders|scratchpad)[\\/]/i;
const DOC = /\.(docx|pptx|xlsx|pdf)\b/i;
const RULES = /(CLAUDE|AGENTS|SKILL)\.md$|(^|[\\/])(settings(\.local)?|routes)\.json$/i;
const BIG_CHARS = 3000, MANY_FILES = 3;
function isImportant(calls, cmd) {
  const files = new Set(); let chars = 0;
  for (const b of calls) {
    const i = b.input || {};
    if (OUTPUT_TOOL.test(b.name) && !/^(Write|Edit|MultiEdit|NotebookEdit)$/.test(b.name)) return true; // 发文件给用户、发布、导出
    if (/^(Write|Edit|MultiEdit|NotebookEdit)$/.test(b.name)) {
      const f = String(i.file_path || i.notebook_path || '');
      if (TEMP.test(f) || /[\\/]memory[\\/]/.test(f)) continue;
      if (RULES.test(f) || DOC.test(f)) return true;
      files.add(f.toLowerCase());
      chars += String(i.content || i.new_string || i.new_source || '').length + (i.edits || []).reduce((n, e) => n + String(e.new_string || '').length, 0);
    } else if (SHELL.test(b.name)) {
      const c = cmd(b).replace(/[^\s"']*(?:[\\/]te?mp[\\/]|[\\/]var[\\/]folders[\\/]|scratchpad)[^\s"']*/gi, 'TEMP'); // 写到临时目录的不算
      if (/\bgit\s+(-\S+\s+\S+\s+)*(commit|push)\b/.test(c)) return true;
      if (!SHELL_WRITE.test(c)) continue;
      if (DOC.test(c) || /(CLAUDE|AGENTS|SKILL)\.md\b/i.test(c)) return true;
      // 能认出写入目标才按文件计数（同一文件只算一次），认不出的只计字符
      const targets = [...c.matchAll(/(?:>>?\s*|\b(?:Set-Content|Add-Content|Out-File)\s+(?:-(?:Literal)?(?:File)?Path\s+)?)["']?([\w.\/\\:-]+\.\w+)/gi)].map((m) => m[1]).filter((f) => f !== 'TEMP');
      for (const f of targets) files.add(f.replace(/\\/g, '/').toLowerCase());
      if (targets.length || !/TEMP/.test(c)) chars += c.length;
    }
  }
  return files.size >= MANY_FILES || chars >= BIG_CHARS;
}

const chunks = [];
process.stdin.on('data', (d) => chunks.push(d));
process.stdin.on('end', () => {
  try {
    const raw = decodeStdin(Buffer.concat(chunks)).trim();
    const ev = JSON.parse(raw || '{}');
    if (ev.stop_hook_active || !ev.transcript_path) return;
    let turn = []; const failed = new Set(); const results = new Map(); let turnStart = 0;
    for (const l of readTail(ev.transcript_path)) {
      if (!l) continue;
      let e; try { e = JSON.parse(l); } catch { continue; }
      if (e.isSidechain) continue; // 子代理内部的调用不算主会话的
      if (isRealUserPrompt(e)) { turn = []; failed.clear(); results.clear(); turnStart = Date.parse(e.timestamp) || 0; continue; }
      const c = e.message && e.message.content;
      if (!Array.isArray(c)) continue;
      for (const b of c) {
        if (e.type === 'assistant' && b.type === 'tool_use') turn.push(b);
        if (e.type === 'user' && b.type === 'tool_result') { if (b.is_error) failed.add(b.tool_use_id); else results.set(b.tool_use_id, resultText(b.content)); }
      }
    }
    const ok = turn.filter((b) => !failed.has(b.id) && !IGNORE.test(b.name));
    if (ok.length < MIN_TOOLS) return;
    const cmd = (b) => String((b.input || {}).command || '');
    if (startedSince(ev.session_id, turnStart)) return; // 本轮 delegate.mjs run 真的开跑过
    if (ok.some((b) => SHELL.test(b.name) && isGeminiInvoke(cmd(b)) && /"completed_file_reads"/.test(results.get(b.id) || ''))) return; // 直接调了 Gemini 入口并拿到回执
    if (!isImportant(ok, cmd)) return;
    process.stdout.write(JSON.stringify({
      decision: 'block',
      reason: `[委派检查] 这一轮用了 ${ok.length} 次工具、产出了文件或改动，但没有派给 Codex/Gemini。收尾前按全局规则判断一次：`
        + '如果产出是要交给用户的重要成果（成稿、剧本、报告、方案、代码改动、配置），先用 multi-agent 技能派另一个模型独立复核一轮'
        + `（node "${DELEGATE}" run --kind review …，成稿/长文用 --text-file 传给 Gemini，代码给 Codex），核对意见后再交付；`
        + '如果确实不需要（Claude 主导的设计稿、很小的改动、用户明确说不用、这轮只是在执行别人已复核过的方案），不用派，在给用户的回复里用一句话说明为什么没派，然后正常结束。'
    }));
  } catch (err) {
    process.stderr.write(`delegate-stop: ${err && err.code || 'error'} ${err && err.message || ''}\n`.slice(0, 300)); // 放行，但留个痕迹
  }
});
