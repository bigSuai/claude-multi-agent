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


// 新模型：同家族新版本由 delegate.mjs 每小时从 CLI 目录自动切换，不用管。
// 冒出 routes.json 里没写的新家族（新名字）时不自动启用，只提醒一次，让 Claude 告诉用户并问要不要纳入。
function newFamilyNote() {
  const seenFile = path.join(STATE, 'families-seen.json');
  let routes = {}; try { routes = JSON.parse(fs.readFileSync(path.join(STATE, '..', 'routes.json'), 'utf8').replace(/^\uFEFF/, '')); } catch { return null; }
  let seen = null; try { seen = JSON.parse(fs.readFileSync(seenFile, 'utf8')); } catch { }
  const now = {}; const fresh = [];
  for (const agent of ['codex', 'gemini']) {
    let fams = {}; try { fams = JSON.parse(fs.readFileSync(path.join(STATE, agent + '-catalog.json'), 'utf8')).families || {}; } catch { }
    const cfg = routes[agent] || {};
    const known = new Set([...Object.values(cfg.families || {}).flat(), ...(cfg.excluded || [])]);
    now[agent] = Object.keys(fams).filter((f) => !f.startsWith('_') && !known.has(f));
    if (seen) for (const f of now[agent]) if (!(seen[agent] || []).includes(f)) fresh.push(`${agent}: ${fams[f].model || f}`);
  }
  // 名字格式认不出的型号（_ignored）也提醒，否则新命名会被悄悄漏掉；known_ignored 里是已确认不用的
  let ign = []; try { ign = JSON.parse(fs.readFileSync(path.join(STATE, 'gemini-catalog.json'), 'utf8')).families._ignored || []; } catch { }
  now.unparsed = ign.filter((id) => !((routes.gemini || {}).known_ignored || []).includes(id));
  for (const id of now.unparsed) if (!((seen || {}).unparsed || []).includes(id)) fresh.push(`gemini: ${id}（脚本认不出这个命名格式）`);
  if (!seen || fresh.length) fs.writeFileSync(seenFile, JSON.stringify(now));
  if (!fresh.length) return null;
  return `[新模型家族] CLI 目录里出现 routes.json 没写的新家族：${fresh.join('，')}。它不会被自动启用（同家族新版本才会自动切）。找个合适时机告诉用户，查一下它的定位（可派 Codex/Gemini 联网查），问用户要不要加进 routes.json 的 families 或 excluded。`;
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
      notes.push(`[派活检查] 本会话已连续 ${s.count} 次工具调用没有委派。按全局规则，停下来看一眼接下来的步骤：联网调研/查资料、写独立脚本或工具、调试报错、代码评审、读多张图或长文档、看视频听音频、照既定设计写前端页面——这些默认用 multi-agent 技能（node "${DELEGATE}" run …，后台跑）派给 Codex 或 Gemini，自己并行做别的。品牌方向/设计规范/海报等 Claude 主导的设计稿、需要本会话细节的小步骤继续自己做。确实没有可派的就继续，不必回复这条。`);
    }
    const q = claudeRefreshNote(cmd);
    if (q) notes.push(q);
    const nf = newFamilyNote();
    if (nf) notes.push(nf);
    if (notes.length) {
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: notes.join('\n\n') } }));
    }
  } catch { /* 钩子出错不打扰会话 */ }
});
