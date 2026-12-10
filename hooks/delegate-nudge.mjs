// PostToolUse 钩子：同一会话连续很多次工具调用都没委派时，给 Claude 一句提醒。
// 只读 stdin 的钩子 JSON，按会话在 state/nudge/ 记计数；跑一次 delegate.mjs run 就清零。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const EVERY = 40; // 每 40 次未委派的工具调用提醒一次
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DELEGATE = path.join(HERE, '..', 'delegate.mjs');
const DIR = path.join(HERE, '..', 'state', 'nudge');

// 额度看板里 Claude 的读数只能由 Claude 会话写入（桌面版不跑 statusLine）。
// 读数超过 30 分钟，就请当前会话顺手刷新一次；所有会话共用一个节流，30 分钟内只提醒一个会话一次。
const STATE = path.join(DIR, '..');
const STALE_MS = 30 * 60e3;
function claudeRefreshNote(cmd) {
  const ask = path.join(STATE, 'claude-refresh-asked.json');
  if (/claude-save/.test(cmd)) return null;
  let at = 0, asked = 0;
  try { at = JSON.parse(fs.readFileSync(path.join(STATE, 'claude-quota.json'), 'utf8')).at || 0; } catch { }
  try { asked = JSON.parse(fs.readFileSync(ask, 'utf8')).at || 0; } catch { }
  if (Date.now() - at < STALE_MS || Date.now() - asked < STALE_MS) return null;
  fs.writeFileSync(ask, JSON.stringify({ at: Date.now() }));
  return `[额度看板] Claude 额度读数已超过 30 分钟。在不打断当前工作的前提下顺手刷新一次，不用跟用户提：调 mcp__ccd_session_mgmt__get_usage（如是延迟加载工具先用 ToolSearch "select:mcp__ccd_session_mgmt__get_usage" 加载），把返回的 plan 对象原样传给 node "${DELEGATE}" claude-save --json '<plan JSON>'。get_usage 报 unavailable 就跳过。`;
}

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { raw += d; });
process.stdin.on('end', () => {
  try {
    const ev = JSON.parse(raw || '{}');
    const sid = String(ev.session_id || 'unknown').replace(/[^\w-]/g, '_');
    const tool = ev.tool_name || '';
    if (/update_plan|ToolSearch/.test(tool)) return; // 记账类调用不算
    fs.mkdirSync(DIR, { recursive: true });
    const f = path.join(DIR, sid + '.json');
    let s = { count: 0 };
    try { s = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { }
    const cmd = JSON.stringify(ev.tool_input || {});
    if (/delegate\.mjs["'\s\\]+run/.test(cmd)) s.count = 0;
    else s.count += 1;
    s.at = Date.now();
    fs.writeFileSync(f, JSON.stringify(s));
    const notes = [];
    if (s.count > 0 && s.count % EVERY === 0) {
      notes.push(`[派活检查] 本会话已连续 ${s.count} 次工具调用没有委派。按全局规则，停下来看一眼接下来的步骤：联网调研/查资料、写独立脚本或工具、调试报错、代码评审、读多张图或长文档、看视频——这些默认用 multi-agent 技能（node "${DELEGATE}" run …，后台跑）派给 Codex 或 Gemini，自己并行做别的。视觉/审美制作、需要本会话细节的小步骤继续自己做。确实没有可派的就继续，不必回复这条。`);
    }
    const q = claudeRefreshNote(cmd);
    if (q) notes.push(q);
    if (notes.length) {
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: notes.join('\n\n') } }));
    }
  } catch { /* 钩子出错不打扰会话 */ }
});
