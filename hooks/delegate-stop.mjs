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
const DELEGATE_CMD = /delegate\.mjs["'\s]+run\b|gemini-delegate[\\/]+invoke\.(mjs|ps1)/;

function readTail(file) {
  const size = fs.statSync(file).size;
  const start = Math.max(0, size - TAIL_BYTES);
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

const chunks = [];
process.stdin.on('data', (d) => chunks.push(d));
process.stdin.on('end', () => {
  try {
    const raw = decodeStdin(Buffer.concat(chunks)).trim();
    const ev = JSON.parse(raw || '{}');
    if (ev.stop_hook_active || !ev.transcript_path) return;
    let turn = []; const failed = new Set();
    for (const l of readTail(ev.transcript_path)) {
      if (!l) continue;
      let e; try { e = JSON.parse(l); } catch { continue; }
      if (e.isSidechain) continue; // 子代理内部的调用不算主会话的
      if (isRealUserPrompt(e)) { turn = []; failed.clear(); continue; }
      const c = e.message && e.message.content;
      if (!Array.isArray(c)) continue;
      for (const b of c) {
        if (e.type === 'assistant' && b.type === 'tool_use') turn.push(b);
        if (e.type === 'user' && b.type === 'tool_result' && b.is_error) failed.add(b.tool_use_id);
      }
    }
    const ok = turn.filter((b) => !failed.has(b.id) && !IGNORE.test(b.name));
    if (ok.length < MIN_TOOLS) return;
    const cmd = (b) => String((b.input || {}).command || '');
    if (ok.some((b) => SHELL.test(b.name) && DELEGATE_CMD.test(cmd(b)))) return; // 本轮真的执行过委派
    const produced = ok.some((b) => OUTPUT_TOOL.test(b.name) || (SHELL.test(b.name) && SHELL_WRITE.test(cmd(b))));
    if (!produced) return;
    process.stdout.write(JSON.stringify({
      decision: 'block',
      reason: `[委派检查] 这一轮用了 ${ok.length} 次工具、产出了文件或改动，但没有派给 Codex/Gemini。收尾前按全局规则判断一次：`
        + '如果产出是要交给用户的重要成果（成稿、剧本、报告、方案、代码改动、配置），先用 multi-agent 技能派另一个模型独立复核一轮'
        + `（node "${DELEGATE}" run --kind review …，成稿/长文用 --text-file 传给 Gemini，代码给 Codex），核对意见后再交付；`
        + '如果确实不需要（纯视觉/审美制作、很小的改动、用户明确说不用、这轮只是在执行别人已复核过的方案），不用派，在给用户的回复里用一句话说明为什么没派，然后正常结束。'
    }));
  } catch (err) {
    process.stderr.write(`delegate-stop: ${err && err.code || 'error'} ${err && err.message || ''}\n`.slice(0, 300)); // 放行，但留个痕迹
  }
});
