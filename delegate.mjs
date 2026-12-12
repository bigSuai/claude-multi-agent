#!/usr/bin/env node
// Claude 主控的多智能体委派路由：Codex CLI（ChatGPT 订阅）+ Antigravity CLI（Gemini 订阅）。
// 用法见同目录 README.md。只用 Node 内置模块。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROUTES = JSON.parse(fs.readFileSync(path.join(HERE, 'routes.json'), 'utf8'));
const STATE = path.join(HERE, 'state');
fs.mkdirSync(STATE, { recursive: true });
const IS_WINDOWS = process.platform === 'win32';
const PYTHON = process.env.MA_PYTHON || (IS_WINDOWS ? 'python' : 'python3');
const BRIDGE = path.join(HERE, 'gemini', 'bridge.py');
const npmCodex = process.env.APPDATA &&
  path.join(process.env.APPDATA, 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
const CODEX_JS = process.env.MA_CODEX_JS
  ? path.resolve(process.env.MA_CODEX_JS)
  : npmCodex && fs.existsSync(npmCodex) ? npmCodex : null;
const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const TIERS = ['quick', 'standard', 'deep', 'hard', 'max'];
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const TMP = path.resolve(process.env.MA_TMP || path.join(os.tmpdir(), 'claude-multi-agent'));

// ---------- 小工具 ----------
function sh(cmd, args, { input = '', timeoutMs = 120000, cwd, windowsVerbatimArguments = false } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, windowsHide: true, windowsVerbatimArguments });
    let out = '', err = '', killed = false;
    const timer = setTimeout(() => { killed = true; child.kill(); }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, out, err: String(e), killed }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err, killed }); });
    child.stdin.end(input);
  });
}

function runCodexCli(args, options) {
  if (CODEX_JS) return sh(process.execPath, [CODEX_JS, ...args], options);
  if (!IS_WINDOWS) return sh('codex', args, options);

  // cmd.exe parses the command, and the npm .cmd shim expands %* again.
  const escapeCmd = (value) => value.replace(/([()\[\]%!^"<>&|;, *?])/g, '^$1');
  const escaped = args.map((arg) => {
    const quoted = '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, '$1$1') + '"';
    return escapeCmd(escapeCmd(quoted));
  });
  const command = '"codex.cmd ' + escaped.join(' ') + '"';
  return sh(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/v:off', '/c', command],
    { ...options, windowsVerbatimArguments: true });
}
const readJson = (f, dflt) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return dflt; } };
const writeJson = (f, v) => fs.writeFileSync(f, JSON.stringify(v, null, 2));
const verKey = (v) => v.split('.').map(Number);
const verGt = (a, b) => { const x = verKey(a), y = verKey(b); for (let i = 0; i < Math.max(x.length, y.length); i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); } return false; };
function nearestEffort(want, supported) {
  if (supported.includes(want)) return want;
  const i = EFFORTS.indexOf(want);
  for (let k = i; k >= 0; k--) if (supported.includes(EFFORTS[k])) return EFFORTS[k];
  return supported.find((e) => EFFORTS.includes(e)) || supported[0];
}

// ---------- 模型目录（实时，缓存 1 小时）----------
async function codexCatalog(fresh) {
  const cacheFile = path.join(STATE, 'codex-catalog.json');
  const cached = readJson(cacheFile);
  if (!fresh && cached && Date.now() - cached.at < 3600e3) return cached.families;
  const r = await runCodexCli(['debug', 'models'], { timeoutMs: 120000 });
  if (r.code !== 0) {
    // 读目录失败（多半是联网慢超时）时，有旧缓存就先用旧的，别让整次委派失败
    if (cached && cached.families) return cached.families;
    throw new Error('codex debug models 失败: ' + (r.killed ? '超时' : (r.err || r.out).slice(-500)));
  }
  const list = JSON.parse(r.out).models || [];
  const families = {}; const ignored = [];
  for (const m of list) {
    if (m.visibility !== 'list' || m.upgrade) continue; // 隐藏或即将下线的不要
    const hit = /^gpt-(\d+(?:\.\d+)*)(?:-([a-z][a-z0-9-]*))?$/.exec(m.slug);
    if (!hit) { ignored.push(m.slug); continue; }
    const ver = hit[1], fam = hit[2] || 'base';
    if (!families[fam] || verGt(ver, families[fam].version)) {
      families[fam] = { model: m.slug, version: ver, efforts: (m.supported_reasoning_levels || []).map((x) => x.effort) };
    }
  }
  if (ignored.length) families._ignored = ignored;
  writeJson(cacheFile, { at: Date.now(), families });
  return families;
}

async function geminiCatalog(fresh) {
  const cacheFile = path.join(STATE, 'gemini-catalog.json');
  const cached = readJson(cacheFile);
  if (!fresh && cached && Date.now() - cached.at < 3600e3) return cached.families;
  const r = await sh(PYTHON, ['-B', BRIDGE, 'catalog'], { timeoutMs: 150000 });
  if (r.code !== 0) {
    if (cached && cached.families) return cached.families; // 联网失败时先用旧目录
    throw new Error((r.err || r.out).trim().slice(-500));
  }
  const families = {};
  const ignored = [];
  for (const id of JSON.parse(r.out).models) {
    const hit = /^gemini-(\d+(?:\.\d+)*)-([a-z][a-z0-9-]*)-(low|medium|high|xhigh|max)$/.exec(id);
    if (!hit) { ignored.push(id); continue; }
    const [, ver, fam, eff] = hit;
    const f = families[fam];
    if (!f || verGt(ver, f.version)) families[fam] = { version: ver, efforts: { [eff]: id } };
    else if (ver === f.version) f.efforts[eff] = id;
  }
  if (ignored.length) families._ignored = ignored;
  writeJson(cacheFile, { at: Date.now(), families });
  return families;
}

function pickModel(agent, catalog, tier, kind, familyOverride) {
  const cfg = ROUTES[agent];
  const t = cfg.tiers[tier];
  const role = (cfg.kind_role_override || {})[kind] || t.role;
  // --family 手动指定家族（可用 excluded 里的，如 carbon），仍取该家族最新版本，思考档位按 tier 取最接近的
  if (familyOverride && !catalog[familyOverride]) throw new Error(`${agent} 目录里没有家族 ${familyOverride}，可选: ${Object.keys(catalog).filter((f) => !f.startsWith('_')).join(', ')}`);
  for (const fam of familyOverride ? [familyOverride] : cfg.families[role]) {
    const f = catalog[fam];
    if (!f) continue;
    if (agent === 'codex') return { model: f.model, effort: nearestEffort(t.effort, f.efforts), family: fam, role };
    const eff = nearestEffort(t.effort, Object.keys(f.efforts));
    return { model: f.efforts[eff], effort: eff, family: fam, role };
  }
  throw new Error(`${agent} 目录里没有角色 ${role} 对应的家族 ${cfg.families[role]}，运行 status 看 unmapped 并更新 routes.json`);
}

// ---------- 额度 ----------
// 统一成 [{window:'5h'|'week', remaining, resets_at(ms), length_ms}]
function codexWindowsFromRateLimits(rl) {
  const out = [];
  for (const w of [rl?.primary, rl?.secondary]) {
    if (!w || w.used_percent == null) continue;
    const len = (w.window_minutes || 0) * 60e3;
    out.push({ window: w.window_minutes <= 600 ? '5h' : 'week', remaining: 100 - w.used_percent,
      resets_at: (w.resets_at || 0) * 1000, length_ms: len });
  }
  return out;
}
function findRateLimits(text, withTime = false) {
  let last = null, lastTs = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes('rate_limits')) continue;
    try {
      const root = JSON.parse(line);
      const stack = [root];
      while (stack.length) {
        const o = stack.pop();
        if (o && typeof o === 'object') {
          if (o.rate_limits && (o.rate_limits.primary || o.rate_limits.secondary)) { last = o.rate_limits; lastTs = Date.parse(root.timestamp) || 0; }
          for (const v of Object.values(o)) if (v && typeof v === 'object') stack.push(v);
        }
      }
    } catch { /* 非 JSON 行 */ }
  }
  return withTime ? (last && { rate_limits: last, at: lastTs }) : last;
}
function codexQuotaFromSessions() {
  // 从最近的 Codex 会话记录里取（桌面版和 CLI 都会写），只看最近几份
  const root = path.join(CODEX_HOME, 'sessions');
  const files = [];
  const walk = (d, depth) => { let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of es) { const p = path.join(d, e.name); if (e.isDirectory() && depth < 4) walk(p, depth + 1); else if (e.name.endsWith('.jsonl')) files.push(p); } };
  walk(root, 0);
  files.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  // 文件修改时间不可靠（旧会话被续用），以记录行自己的 timestamp 为准
  let best = null;
  for (const f of files.slice(0, 6)) {
    const hit = findRateLimits(fs.readFileSync(f, 'utf8'), true);
    if (hit && (!best || hit.at > best.at)) best = hit;
  }
  return best;
}
function codexQuota() {
  const ledger = readJson(path.join(STATE, 'codex-quota.json'));
  const sess = codexQuotaFromSessions();
  const best = [ledger, sess].filter(Boolean).sort((a, b) => b.at - a.at)[0];
  if (!best) return { known: false, windows: [] };
  const ageH = (Date.now() - best.at) / 3600e3;
  let windows = codexWindowsFromRateLimits(best.rate_limits);
  // 窗口已重置的话，旧读数作废，按满额处理
  windows = windows.map((w) => { if (!w.resets_at || w.resets_at >= Date.now() || !w.length_ms) return w;
    let r = w.resets_at; while (r < Date.now()) r += w.length_ms; return { ...w, remaining: 100, resets_at: r }; });
  return { known: true, stale: ageH > 6, age_hours: +ageH.toFixed(1), windows, plan: best.rate_limits.plan_type };
}
let geminiQuotaPromise = null;
function geminiQuota() { return (geminiQuotaPromise ||= geminiQuotaRaw()); }
async function geminiQuotaRaw() {
  const cacheFile = path.join(STATE, 'gemini-quota.json');
  const cached = readJson(cacheFile);
  if (cached && Date.now() - cached.at < 300e3) return cached.q;
  const r = await sh(PYTHON, ['-B', BRIDGE, 'usage'], { timeoutMs: 90000 });
  if (r.code !== 0) return { known: false, error: (r.err || r.out).trim().slice(-300), windows: [] };
  const windows = [];
  for (const [pool, win, remaining, reset] of JSON.parse(r.out).rows) {
    if (!/gemini/i.test(pool)) continue;
    const week = /week/i.test(win);
    const length_ms = week ? 7 * 864e5 : 5 * 3600e3;
    let resets_at = Date.parse(reset);
    if (!Number.isFinite(resets_at) || resets_at < Date.now()) resets_at = Date.now() + length_ms; // 满额时 agy 给 1970
    windows.push({ window: week ? 'week' : '5h', remaining, resets_at, length_ms });
  }
  const q = { known: windows.length > 0, windows };
  if (q.known) writeJson(cacheFile, { at: Date.now(), q });
  return q;
}
// 额度状态：
//   burn   临近重置还剩很多 → 升一档、优先派它、可多派交叉评审，别让额度过期作废
//   normal 按匀速消耗
//   save   离重置还早但剩得少 → 降一档、能换人就换人
//   blocked 低于下限 → 只在能力上非它不可时才派
// slack = 已过时间比例 − 已用比例，用于同状态下比较谁更闲
// 冲刺期限（routes.json 的 deadlines）：比如重置卡快过期，要在某个时间点前把本周额度用完。
// 期限内该家强制 burn、不受周下限拦截（就是要用光），5 小时下限照旧防撞墙；过了期限自动失效。
function activeDeadline(agent) {
  if (!agent) return null;
  const now = Date.now();
  return (ROUTES.deadlines || []).find((d) => d.agent === agent && Date.parse(d.until) > now && (!d.from || Date.parse(d.from) <= now)) || null;
}
function assess(q, agent) {
  const { five_hour_floor, weekly_floor, burn_hours, burn_margin, save_ratio } = ROUTES.quota;
  const dl = activeDeadline(agent);
  if (!q.known) return dl ? { mode: 'burn', blocked: false, slack: 0, note: '额度未知；冲刺期内按 burn 处理', deadline: { until: Date.parse(dl.until), reason: dl.reason } } : { mode: 'normal', blocked: false, slack: 0, note: '额度未知，按中性处理' };
  let slack = Infinity, blocked = false, mode = 'normal'; const notes = [];
  const main = q.windows.find((w) => w.window === 'week') || q.windows[0];
  for (const w of q.windows) {
    const left = Math.max(0, w.resets_at - Date.now());
    const leftFrac = w.length_ms ? Math.min(1, left / w.length_ms) : 0.5;
    const s = (1 - leftFrac) * 100 - (100 - w.remaining);
    const floor = w.window === '5h' ? five_hour_floor : weekly_floor;
    if (w.remaining < floor && !(dl && w.window === 'week')) { blocked = true; notes.push(`${w.window} 只剩 ${w.remaining}%，低于下限`); }
    notes.push(`${w.window} 剩 ${w.remaining}%，${(left / 3600e3).toFixed(1)}h 后重置`);
    if (w !== main) continue; // 均衡只看主窗口（周），5h 只用来防撞墙
    slack = s;
    const evenNeed = leftFrac * 100;            // 按匀速，到重置前还该用掉多少
    if (left / 3600e3 <= burn_hours && w.remaining - evenNeed >= burn_margin) mode = 'burn';
    else if (evenNeed > 0 && w.remaining / evenNeed < save_ratio) mode = 'save';
  }
  let deadline;
  if (dl) {
    const until = Date.parse(dl.until), hours = Math.max(0.1, (until - Date.now()) / 3600e3);
    const left = main ? main.remaining : null;
    deadline = { until, reason: dl.reason, hours: +hours.toFixed(1), remaining: left, per_hour: left == null ? null : +(left / hours).toFixed(2) };
    mode = 'burn';
    notes.push(`冲刺：${hours.toFixed(1)}h 内要用掉剩下的 ${left}%（平均每小时 ${deadline.per_hour}%）`);
  }
  if (blocked) mode = 'blocked';
  const advice = { burn: '快重置且剩得多：升档、优先派、可用 --agent both 交叉评审，把原本 Claude 自己做的非视觉活也派过去',
    normal: '按匀速使用', save: '剩得少且离重置远：降档、优先派给另一方，小活 Claude 自己做', blocked: '低于下限：除非能力上非它不可，否则不派' }[mode];
  const out = { mode, blocked, slack: Number.isFinite(slack) ? +slack.toFixed(1) : 0, note: notes.join('；'), advice: dl && !blocked ? `冲刺期（${dl.reason}）：能派它的都派它，升档，评审用 --agent both，Claude 自己做的非视觉活也尽量派过去` : advice };
  if (deadline) out.deadline = deadline;
  return out;
}

const MODE_RANK = { burn: 3, normal: 2, save: 1, blocked: 0 };
const EFFORT_RANK = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
function shiftTier(tier, d) { return TIERS[Math.min(TIERS.length - 1, Math.max(0, TIERS.indexOf(tier) + d))]; }

// ---------- 路由 ----------
async function route({ agent, tier, kind, needs, quotasOverride }) {
  const reasons = [];
  const quotas = quotasOverride || { codex: assess(codexQuota(), 'codex'), gemini: assess(await geminiQuota(), 'gemini') };
  let candidates = agent === 'auto' ? [...(ROUTES.affinity[kind] || ['codex', 'gemini'])] : [agent];
  // 冲刺中的一家：亲和度里没有它的种类（翻译、长文档等）也把它加进候选，排在最前
  if (agent === 'auto') for (const a of ['codex', 'gemini']) if (quotas[a].deadline && !quotas[a].blocked) {
    if (!candidates.includes(a)) reasons.push(`${a} 冲刺期，加入候选`);
    candidates = [a, ...candidates.filter((x) => x !== a)];
  }
  // 能力约束优先于额度：改文件只能 Codex，视频/审片只能 Gemini（Codex 没有视频输入），纯音频两家都能听
  if (needs.video && needs.write) throw new Error('带视频的任务只能走 Gemini（只读），不能同时 --write；先让 Gemini 出结论，再另派 Codex 改文件');
  if (needs.video && agent === 'codex') throw new Error('Codex 不支持视频输入（--video / --review-video），请用 --agent gemini 或 auto');
  const forced = needs.write ? 'codex' : needs.video ? 'gemini' : null;
  let chosen;
  if (agent !== 'auto') chosen = agent;
  else if (forced) {
    chosen = forced;
    reasons.push(needs.write ? '需要改文件，只有 Codex 通道可写' : '带视频，只有 Gemini 通道支持');
  } else {
    let open = candidates.filter((a) => !quotas[a].blocked);
    for (const a of candidates) if (quotas[a].blocked) reasons.push(`${a} 额度低于下限，跳过`);
    if (open.length === 0) {
      const other = ['codex', 'gemini'].find((a) => !candidates.includes(a) && !quotas[a].blocked);
      if (!other) throw new Error('两边额度都低于下限，这个任务由 Claude 自己做：' + JSON.stringify(quotas));
      reasons.push(`${candidates.join('/')} 额度见底，改派 ${other}`);
      open = [other];
    }
    // 先比状态（burn > normal > save），同状态再看谁明显更闲，否则按亲和度顺序
    chosen = open[0];
    for (const a of open.slice(1)) {
      const dr = MODE_RANK[quotas[a].mode] - MODE_RANK[quotas[chosen].mode];
      if (dr > 0 || (dr === 0 && quotas[a].slack - quotas[chosen].slack > ROUTES.quota.pace_slack)) chosen = a;
    }
    if (chosen !== open[0]) reasons.push(`${open[0]}（${quotas[open[0]].mode}）让给 ${chosen}（${quotas[chosen].mode}，更有余量）`);
  }
  const q = quotas[chosen];
  let tierUsed = tier;
  // 指定了 agent 时只做 burn 升档（不浪费快作废的额度），不做 save 降档（尊重指定）
  if (agent === 'auto' || q.mode === 'burn') {
    if (q.mode === 'burn') tierUsed = shiftTier(tier, +1);
    else if (q.mode === 'save' || q.mode === 'blocked') tierUsed = shiftTier(tier, -1);
    if (tierUsed !== tier) reasons.push(`${chosen} 处于 ${q.mode}，档位 ${tier}→${tierUsed}`);
  }
  if (q.blocked) reasons.push(`注意：${chosen} 额度低于下限（${q.note}），${agent === 'auto' ? '因能力限制' : '按指定'}仍派给它`);
  return { agent: chosen, tier: tierUsed, reasons, quotas };
}

// kind 规整：别名（ui、motion → frontend）、最低档位（frontend 至少 hard）、Claude 主导类只在指定 agent 时放行（出备选）
function normalizeKind(kind, tier, agentArg) {
  const k = (ROUTES.kind_alias || {})[kind] || kind;
  if ((ROUTES.claude_only || []).includes(k) && agentArg === 'auto') throw new Error(`kind=${k} 属于品牌方向、设计规范、海报/PPT/图表样式、生图构图，由 Claude 主导，不自动委派。要 Astra 出备选稿：加 --agent codex（或 both）；照既定设计写页面、组件、动效：用 --kind frontend；只做截图复核：--kind review --image 截图`);
  const min = (ROUTES.kind_min_tier || {})[k];
  let t = tier, note = '';
  if (min && TIERS.indexOf(tier) < TIERS.indexOf(min)) { t = min; note = `${k} 最低 ${min} 档，${tier}→${min}`; }
  if (k !== kind) note = [`kind ${kind} 按 ${k} 处理`, note].filter(Boolean).join('；');
  return { kind: k, tier: t, note };
}

// 用假数据检查四种情形：node delegate.mjs selftest
function selftest() {
  const H = 3600e3, W = 7 * 864e5, now = Date.now();
  const mk = (remaining, hoursLeft) => ({ known: true, windows: [{ window: 'week', remaining, resets_at: now + hoursLeft * H, length_ms: W }] });
  const cases = { '快重置·剩很多(70%,12h)': mk(70, 12), '快重置·剩很少(10%,12h)': mk(10, 12),
    '离重置远·剩很多(90%,140h)': mk(90, 140), '离重置远·剩很少(20%,140h)': mk(20, 140), '中途·匀速(50%,84h)': mk(50, 84), '见底(5%,100h)': mk(5, 100) };
  const out = {};
  for (const [k, v] of Object.entries(cases)) { const a = assess(v); out[k] = `${a.mode} slack=${a.slack}`; }
  return out;
}
async function selftestRoutes() {
  const H = 3600e3, W = 7 * 864e5, now = Date.now();
  const mk = (remaining, hoursLeft) => assess({ known: true, windows: [{ window: 'week', remaining, resets_at: now + hoursLeft * H, length_ms: W }] });
  const sc = [
    ['评审：Codex 省着、Gemini 快过期', { codex: mk(20, 140), gemini: mk(70, 12) }, { kind: 'review', tier: 'standard', needs: {} }],
    ['写代码：Codex 快过期', { codex: mk(70, 12), gemini: mk(50, 84) }, { kind: 'code', tier: 'deep', needs: { write: true } }],
    ['写代码：Codex 省着', { codex: mk(20, 140), gemini: mk(50, 84) }, { kind: 'code', tier: 'hard', needs: { write: true } }],
    ['调研：Gemini 见底', { codex: mk(50, 84), gemini: mk(5, 100) }, { kind: 'research', tier: 'standard', needs: {} }],
    ['前端：两边都匀速', { codex: mk(50, 84), gemini: mk(50, 84) }, { kind: 'frontend', tier: 'hard', needs: { write: true } }],
    ['纯音频：两边匀速', { codex: mk(50, 84), gemini: mk(50, 84) }, { kind: 'media', tier: 'standard', needs: { audio: true } }],
    ['纯音频：Gemini 见底', { codex: mk(50, 84), gemini: mk(5, 100) }, { kind: 'media', tier: 'standard', needs: { audio: true } }],
    ['视频：Codex 快过期也只走 Gemini', { codex: mk(70, 12), gemini: mk(20, 140) }, { kind: 'media', tier: 'standard', needs: { video: true } }],
  ];
  const out = {};
  for (const [name, quotasOverride, t] of sc) { const r = await route({ agent: 'auto', ...t, quotasOverride }); out[name] = `${r.agent} ${t.tier}→${r.tier} | ${r.reasons.join('；')}`; }
  // 能力约束：视频不能派 Codex、视频不能 --write
  for (const [name, a] of [['视频指定 codex', { agent: 'codex', needs: { video: true } }], ['视频加 --write', { agent: 'auto', needs: { video: true, write: true } }]]) {
    try { await route({ ...a, tier: 'standard', kind: 'media', quotasOverride: { codex: mk(50, 84), gemini: mk(50, 84) } }); out[name] = '未拒绝（异常）'; } catch (e) { out[name] = '拒绝: ' + e.message; }
  }
  // kind 规整：别名、最低档、Claude 主导类
  for (const [k, t, ag] of [['ui', 'standard', 'auto'], ['frontend', 'deep', 'auto'], ['frontend', 'max', 'auto'], ['design', 'standard', 'auto'], ['design', 'standard', 'codex']]) {
    try { const n = normalizeKind(k, t, ag); out[`kind ${k}/${t}/${ag}`] = `${n.kind}/${n.tier}${n.note ? ' | ' + n.note : ''}`; } catch (e) { out[`kind ${k}/${t}/${ag}`] = '拒绝: ' + e.message.slice(0, 40) + '…'; }
  }
  return out;
}

// ---------- 执行 ----------
// Codex 速度档：priority = Fast（约 2 倍速、额度消耗更多），default = 标准。按额度状态选，不跟随 ~/.codex/config.toml 的全局设置。
function codexServiceTier(mode) {
  const m = (ROUTES.codex.service_tier || { burn: 'priority', normal: 'priority', save: 'default', blocked: 'default' });
  return m[mode] || 'default';
}
async function runCodex({ model, effort, prompt, cwd, write, timeout, images, textFiles = [], serviceTier = 'default' }) {
  for (const f of textFiles) prompt += `\n\n--- ${path.basename(f)} ---\n` + fs.readFileSync(f, 'utf8');
  // On Windows, Chromium launched inside the Codex sandbox crashes (0x80000003) and pops a system error dialog on the user's desktop
  if (IS_WINDOWS && !process.env.MA_ALLOW_BROWSER) prompt = '[Environment limit] You run inside the Codex sandbox on Windows; launching Chrome/Chromium/Edge/chrome-headless-shell here crashes and pops an error dialog on the user\'s desktop. '
    + 'Do not start any browser: no Playwright, Puppeteer, Lighthouse, browser screenshots, or tests/scripts that depend on them. '
    + 'For anything that needs browser verification, end your reply with a "needs browser check" list (page, action, expected result) for the orchestrator to verify.\n\n' + prompt;
  const last = path.join(TMP, `codex-last-${process.pid}-${Date.now()}.txt`);
  fs.mkdirSync(TMP, { recursive: true });
  const args = ['exec', '--json', '--skip-git-repo-check', '-m', model,
    '-c', `model_reasoning_effort="${effort}"`, '-c', `service_tier="${serviceTier}"`, '-c', 'approval_policy="never"',
    '-s', write ? 'workspace-write' : 'read-only', '-C', cwd, '-o', last];
  for (const img of images) args.push('-i', img);
  args.push('-');
  const r = await runCodexCli(args, { input: prompt, timeoutMs: timeout * 1000, cwd });
  const rl = findRateLimits(r.out);
  if (rl) writeJson(path.join(STATE, 'codex-quota.json'), { at: Date.now(), rate_limits: rl });
  let response = ''; try { response = fs.readFileSync(last, 'utf8').trim(); fs.unlinkSync(last); } catch { /* 没写出 */ }
  let usage = null;
  for (const line of r.out.split(/\r?\n/)) { try { const e = JSON.parse(line); if (e.usage) usage = e.usage; } catch { } }
  if (r.killed) throw new Error(`Codex 超时（${timeout}s）`);
  if (r.code !== 0 || !response) throw new Error('Codex 失败: ' + (r.err || r.out).trim().slice(-1500));
  return { response, usage };
}
// Gemini 偶发网络抖动（经代理访问 googleapis 时 EOF / 连接重置等）：只对这类瞬时错误自动重试两次，间隔 15s、45s
const TRANSIENT_RE = /\bEOF\b|ECONNRESET|connection reset|TLS handshake|i\/o timeout|Eligibility check failed|\b(502|503|504)\b|UNAVAILABLE|temporarily unavailable/i;
async function runGeminiRetry(args) {
  const waits = [15, 45];
  for (let i = 0; ; i++) {
    try { const out = await runGemini(args); if (i) out.retries = i; return out; }
    catch (e) {
      if (i >= waits.length || !TRANSIENT_RE.test(e.message)) { if (i) e.message += `（已重试 ${i} 次）`; throw e; }
      await new Promise((r) => setTimeout(r, waits[i] * 1000));
    }
  }
}
async function runGemini({ model, prompt, timeout, images, videos, audios, textFiles, reviewVideo }) {
  fs.mkdirSync(TMP, { recursive: true });
  const tf = path.join(TMP, `gemini-task-${process.pid}-${Date.now()}.md`);
  fs.writeFileSync(tf, prompt, 'utf8');
  const args = ['-B', BRIDGE, 'run', '--model', model, '--task-file', tf, '--timeout', String(timeout)];
  for (const p of images) args.push('--image', p);
  for (const p of videos) args.push('--video', p);
  for (const p of audios) args.push('--audio', p);
  for (const p of textFiles) args.push('--text-file', p);
  if (reviewVideo) args.push('--review-video', reviewVideo);
  const r = await sh(PYTHON, args, { timeoutMs: (timeout + 120) * 1000 * (reviewVideo ? 4 : 1) });
  try { fs.unlinkSync(tf); } catch { }
  if (r.killed) throw new Error(`Gemini 超时（${timeout}s）`);
  if (r.code !== 0) throw new Error((r.err || r.out).trim().slice(-1500));
  return JSON.parse(r.out);
}

function parseArgs(argv) {
  const o = { _: [], image: [], video: [], audio: [], 'text-file': [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { o._.push(a); continue; }
    const k = a.slice(2);
    if (['write', 'fresh'].includes(k)) { o[k] = true; continue; }
    const v = argv[++i];
    if (Array.isArray(o[k])) o[k].push(v); else o[k] = v;
  }
  return o;
}

async function status(fresh) {
  const [cc, gc] = await Promise.all([codexCatalog(fresh).catch((e) => ({ error: e.message })), geminiCatalog(fresh).catch((e) => ({ error: e.message }))]);
  const table = {};
  for (const [agent, cat] of [['codex', cc], ['gemini', gc]]) {
    table[agent] = {};
    if (cat.error) { table[agent] = { error: cat.error }; continue; }
    const ign = cat._ignored; delete cat._ignored;
    for (const t of TIERS) { try { const m = pickModel(agent, cat, t); table[agent][t] = `${m.model} @ ${m.effort}`; } catch (e) { table[agent][t] = e.message; } }
    const mapped = new Set([...Object.values(ROUTES[agent].families).flat(), ...(ROUTES[agent].excluded || [])]);
    table[agent].unmapped_families = Object.keys(cat).filter((f) => !mapped.has(f));
    if (ign) table[agent].ignored_models = ign;
    for (const k of Object.keys(ROUTES[agent].kind_role_override || {})) { try { const m = pickModel(agent, cat, 'standard', k); table[agent]['kind:' + k] = `${m.model} @ ${m.effort}`; } catch (e) { table[agent]['kind:' + k] = e.message; } }
    table[agent].latest = Object.fromEntries(Object.entries(cat).map(([f, v]) => [f, v.model || `gemini-${v.version}-${f}`]));
  }
  const cq = codexQuota(), gq = await geminiQuota();
  return { routes: table, quota: { codex: { ...assess(cq, 'codex'), stale: cq.stale, age_hours: cq.age_hours, plan: cq.plan }, gemini: assess(gq, 'gemini') } };
}

// Claude 的套餐额度只有桌面版 get_usage 工具读得到；由 Claude 会话把读数存进 state，看板和路由从这里取
function claudeQuota() {
  const s = readJson(path.join(STATE, 'claude-quota.json'));
  if (!s) return { known: false, windows: [] };
  const windows = (s.windows || []).map((w) => {
    const week = /week/i.test(w.label);
    const length_ms = week ? 7 * 864e5 : 5 * 3600e3;
    let resets_at = Date.parse(w.resetsAt), remaining = 100 - w.percentUsed, reset_since_read = false;
    if (Number.isFinite(resets_at) && resets_at < Date.now()) { while (resets_at < Date.now()) resets_at += length_ms; remaining = 100; reset_since_read = true; }
    return { window: week ? 'week' : '5h', label: w.label, remaining, resets_at, length_ms, reset_since_read };
  });
  const ageH = (Date.now() - s.at) / 3600e3;
  return { known: windows.length > 0, plan: s.plan, at: s.at, age_hours: +ageH.toFixed(1), stale: ageH > 1, windows };
}
async function quotaAll() {
  const out = {};
  const cq = codexQuota(), gq = await geminiQuota(), aq = claudeQuota();
  for (const [k, q] of [['claude', aq], ['codex', cq], ['gemini', gq]]) out[k] = { ...q, assess: assess(q, k) };
  out.gemini.at = readJson(path.join(STATE, 'gemini-quota.json'))?.at;
  if (cq.known) out.codex.at = Date.now() - cq.age_hours * 3600e3;
  let runs = [];
  try { runs = fs.readFileSync(path.join(STATE, 'runs.jsonl'), 'utf8').trim().split(/\r?\n/).slice(-30).map((l) => JSON.parse(l)).reverse(); } catch { }
  return { now: Date.now(), quota: out, runs };
}
async function readStdin() { let s = ''; for await (const c of process.stdin) s += c; return s; }

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const cmd = o._[0];
  if (cmd === 'status') return status(o.fresh);
  if (cmd === 'quota') return quotaAll();
  if (cmd === 'claude-save') {
    // 输入：get_usage 返回的 plan 对象（或整个返回），只存额度字段
    const j = JSON.parse(o.json || await readStdin());
    const plan = j.plan && j.plan.windows ? j.plan : j;
    if (!Array.isArray(plan.windows)) throw new Error('没找到 windows 字段，传 get_usage 的 plan 对象');
    const rec = { at: Date.now(), plan: plan.plan, windows: plan.windows.map(({ label, percentUsed, resetsAt }) => ({ label, percentUsed, resetsAt })) };
    writeJson(path.join(STATE, 'claude-quota.json'), rec);
    return { saved: true, ...rec };
  }
  if (cmd === 'selftest') {
    const routes = await selftestRoutes();
    const expect = { '写代码：Codex 快过期': /^codex/, '前端：两边都匀速': /^codex hard→hard/, '纯音频：两边匀速': /^gemini/, '纯音频：Gemini 见底': /^codex/,
      '视频：Codex 快过期也只走 Gemini': /^gemini/, '视频指定 codex': /^拒绝/, '视频加 --write': /^拒绝/, 'kind ui/standard/auto': /^frontend\/hard/,
      'kind frontend/max/auto': /^frontend\/max/, 'kind design/standard/auto': /^拒绝/, 'kind design/standard/codex': /^design\/standard/ };
    const failures = Object.entries(expect).filter(([k, re]) => !re.test(routes[k] || '')).map(([k]) => k);
    if (failures.length) process.exitCode = 3;
    return { assess: selftest(), routes, failures };
  }
  if (cmd !== 'run') throw new Error('用法: delegate.mjs status [--fresh] | run --kind K --tier T [--agent auto|codex|gemini|both] [--family F] [--effort E] (--task "..." | --task-file F) [--cwd D] [--write] ...');
  const agentArg = String(o.agent || 'auto').toLowerCase();
  if (!['auto', 'codex', 'gemini', 'both'].includes(agentArg)) throw new Error('--agent 取值: auto|codex|gemini|both');
  const tierReq = String(o.tier || 'standard').toLowerCase();
  if (!TIERS.includes(tierReq)) throw new Error('tier 取值: ' + TIERS.join('|'));
  const nk = normalizeKind(String(o.kind || 'code').toLowerCase(), tierReq, agentArg);
  const tier = nk.tier, kind = nk.kind;
  if (o.write && agentArg === 'gemini') throw new Error('Gemini 通道只读，不能 --write；改文件用 --agent codex 或 auto');
  let prompt = o.task || '';
  if (o['task-file']) prompt += fs.readFileSync(o['task-file'], 'utf8');
  if (!prompt.trim()) throw new Error('缺少 --task 或 --task-file');
  // 附件先转绝对路径（之后 cwd 可能换成音频目录），并确认存在
  for (const k of ['image', 'video', 'audio', 'text-file']) o[k] = o[k].map((p) => path.resolve(p));
  if (o['review-video']) o['review-video'] = path.resolve(o['review-video']);
  for (const p of [...o.image, ...o.video, ...o.audio, ...o['text-file'], ...(o['review-video'] ? [o['review-video']] : [])])
    if (!fs.existsSync(p)) throw new Error('附件不存在: ' + p);
  const audioWarn = o.audio.filter((p) => !/\.wav$/i.test(p) || fs.statSync(p).size > 20 * 1024 * 1024);
  // Codex 听音频靠自己的 exec 工具读文件：没给 --cwd 时用第一个音频所在目录
  const cwd = path.resolve(o.cwd || (o.audio.length ? path.dirname(o.audio[0]) : process.cwd()));
  // persistent 会长时间自己推进，默认给 4 小时上限；frontend（xhigh/max 写页面）默认 30 分钟；其他默认 15 分钟
  const timeout = Number(o.timeout || (o.effort === 'persistent' ? 14400 : kind === 'frontend' ? 1800 : 900));
  if (!(timeout > 0)) throw new Error('--timeout 需要正数（秒）');
  const needs = { write: !!o.write, video: !!(o.video.length || o['review-video']), audio: !!o.audio.length };
  let agents = agentArg === 'both' ? ['codex', 'gemini'] : [agentArg];
  const preNotes = [];
  if (agentArg === 'both' && needs.video) { agents = ['gemini']; preNotes.push('带视频：--agent both 收敛为 Gemini 单路（Codex 没有视频输入）'); }
  if (o.family && !['codex', 'gemini'].includes(agentArg)) throw new Error('--family 需要同时用 --agent 指定对应的一家（codex 或 gemini）');

  // 第一步：每一路先把路由、模型、档位全部确定，任何一路不合法就整体拒绝，一路都不启动
  const plans = [];
  for (const agent of agents) {
    const r = await route({ agent, tier, kind, needs });
    r.reasons.unshift(...preNotes, ...(nk.note ? [nk.note] : []));
    const minT = (ROUTES.kind_min_tier || {})[kind];
    if (minT && TIERS.indexOf(r.tier) < TIERS.indexOf(minT)) { r.reasons.push(`${kind} 不低于 ${minT} 档，${r.tier}→${minT}`); r.tier = minT; }
    const cat = r.agent === 'codex' ? await codexCatalog(o.fresh) : await geminiCatalog(o.fresh);
    const pick = pickModel(r.agent, cat, r.tier, kind, o.family);
    // --effort 手动指定思考档位（如 Codex 的 persistent、ultra），必须是该模型目录里列出的档位
    if (o.effort) {
      const fam = cat[pick.family];
      const list = r.agent === 'codex' ? (fam.efforts || []) : Object.keys(fam.efforts || {});
      if (!list.includes(o.effort)) throw new Error(`${pick.model} 不支持思考档位 ${o.effort}，可选: ${list.join(', ')}`);
      // 有最低档的 kind（frontend）不允许用 --effort 压到最低档对应的思考档位以下
      const minEffort = minT && ROUTES[r.agent].tiers[minT]?.effort;
      if (minEffort && EFFORT_RANK.indexOf(o.effort) >= 0 && EFFORT_RANK.indexOf(o.effort) < EFFORT_RANK.indexOf(minEffort))
        throw new Error(`kind=${kind} 最低 ${minT} 档（${r.agent} ${minEffort}），--effort ${o.effort} 太低`);
      pick.effort = o.effort;
      if (r.agent === 'gemini') pick.model = fam.efforts[o.effort];
      r.reasons.push(`按 --effort 指定思考档位 ${o.effort}`);
    }
    let agentPrompt = prompt;
    if (r.agent === 'codex' && o.audio.length) {
      const ok = ROUTES.codex.audio_families || [];
      if (!ok.includes(pick.family)) throw new Error(`Codex 家族 ${pick.family} 未确认支持音频输入（routes.json codex.audio_families: ${ok.join(', ') || '空'}）`);
      agentPrompt += `\n\n--- 音频文件（请用你原生的听音能力收听：用 exec 工具把文件读成 base64，再以 audio("data:audio/wav;base64,...") 交给自己听；整段一次提交即可，听音工具会自动按 30 秒分段，文件大就分块读取 base64 拼接后再一次提交，不要自己切成很多小段反复提交（会多耗几倍额度）；不要运行语音识别、Python、ffmpeg 等转写程序。读不到或听不了就在回复第一行写 AUDIO_UNREADABLE 并说明原因） ---\n` + o.audio.join('\n');
      r.reasons.push('Codex 原生听音频：文件路径写进简报，工作目录 ' + cwd);
      if (audioWarn.length) r.reasons.push('注意：非 WAV 或超过 20 MB 的音频未经实测（16 kHz 单声道 10.5 分钟/19 MB 已测通过），建议转成 16 kHz 单声道 WAV: ' + audioWarn.join(', '));
    }
    const serviceTier = r.agent === 'codex' ? codexServiceTier(r.quotas.codex.mode) : undefined;
    if (serviceTier) r.reasons.push(serviceTier === 'priority' ? 'Codex 开 Fast 模式（约 2 倍速，额度按 2 倍扣）' : `codex 处于 ${r.quotas.codex.mode}，关 Fast，用标准速度`);
    plans.push({ r, pick, serviceTier, agentPrompt });
  }

  // 开跑记录：Stop 钩子按 Claude 会话 id 和时间核对"这一轮真的委派过"；只在全部检查通过、即将启动时写
  try { fs.appendFileSync(path.join(STATE, 'started.jsonl'), JSON.stringify({ ts: new Date().toISOString(), session: process.env.CLAUDE_CODE_SESSION_ID || null, agents: plans.map((p) => p.r.agent), kind, tier }) + '\n'); } catch { }
  // 第二步：并行执行
  const results = await Promise.all(plans.map(async ({ r, pick, serviceTier, agentPrompt }) => {
    const t0 = Date.now();
    const receipt = { agent: r.agent, model: pick.model, effort: pick.effort, service_tier: serviceTier, tier_requested: tierReq, tier_used: r.tier, kind,
      routing: r.reasons, quota_before: { [r.agent]: r.quotas[r.agent].note } };
    try {
      const out = r.agent === 'codex'
        ? await runCodex({ model: pick.model, effort: pick.effort, prompt: agentPrompt, cwd, write: !!o.write, timeout, images: o.image, textFiles: o['text-file'], serviceTier })
        : await runGeminiRetry({ model: pick.model, prompt, timeout, images: o.image, videos: o.video, audios: o.audio, textFiles: o['text-file'], reviewVideo: o['review-video'] });
      Object.assign(receipt, { ok: true, ...out });
      if (r.agent === 'codex' && o.audio.length && /^\s*AUDIO_UNREADABLE/.test(out.response || '')) Object.assign(receipt, { ok: false, error: 'Codex 没能听到音频：' + out.response.slice(0, 300) });
      if (r.agent === 'gemini' && o.write) receipt.note = 'Gemini 通道只读，未改动文件；按回稿由 Claude 落地';
      if (r.agent === 'gemini' && o.cwd && !o['text-file'].length) receipt.warning = 'Gemini 在隔离空目录运行，看不到 --cwd；需要它读的文件请用 --text-file 传入';
    } catch (e) { Object.assign(receipt, { ok: false, error: e.message }); }
    receipt.secs = Math.round((Date.now() - t0) / 1000);
    fs.appendFileSync(path.join(STATE, 'runs.jsonl'), JSON.stringify({ ts: new Date().toISOString(), agent: receipt.agent, model: receipt.model,
      effort: receipt.effort, ...(serviceTier ? { service_tier: serviceTier } : {}), tier: receipt.tier_used, kind, ok: receipt.ok, secs: receipt.secs, ...(receipt.ok ? {} : { error: String(receipt.error || '').slice(0, 300) }) }) + '\n');
    return receipt;
  }));
  return results.length === 1 ? results[0] : { results };
}

main().then((r) => { process.stdout.write(JSON.stringify(r, null, 2) + '\n'); if (r.ok === false || (r.results && r.results.some((x) => !x.ok))) process.exitCode = 2; })
  .catch((e) => { process.stderr.write(String(e.message || e) + '\n'); process.exitCode = 1; });
