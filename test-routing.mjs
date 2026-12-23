import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chooseTier, normalizeKind, assess, verifyChoice, videoEvidence, route, decodeText, parseGeminiId, pickModel, readTail, claudeAdvice, videoToolErrors, awakeTimer, geminiLimit, TRANSIENT_RE, PERMANENT_RE, sh } from './delegate.mjs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';

const cfg = JSON.parse(fs.readFileSync(new URL('./routes.json', import.meta.url), 'utf8'));
const choose = (kind, tier, mode, needs = {}) => chooseTier('gemini', 'auto', kind, tier, needs, mode).tierUsed;
test('quota signal uses remaining time and short-window guard', () => {
  const w = (remaining, hours, window = 'week') => ({ window, remaining, length_ms: (window === 'week' ? 168 : 5) * 3600000, resets_at: Date.now() + hours * 3600000 });
  for (const [remaining, hours, expected] of [[89,138,'normal'],[55,10,'burn'],[25,150,'save'],[6,40,'blocked']])
    assert.equal(assess({ known:true, windows:[w(remaining,hours)] }).mode,expected);
  assert.equal(assess({ known:true, windows:[w(65,10),w(8,2,'5h')] }).mode,'blocked');
});
test('routine, creative and specialist limits', () => {
  for (const [mode, general, creative, review] of [['normal','standard','deep','hard'],['burn','deep','hard','max'],['save','standard','standard','hard'],['blocked','standard','standard','hard']]) {
    assert.equal(choose('write','quick',mode),general);
    assert.equal(choose('creative','deep',mode),creative);
    for (const k of ['review','workflow','video-review','multi-source']) assert.equal(choose(k,'standard',mode),review);
    assert.equal(choose('media','quick',mode,{specialist:true}),review);
    assert.equal(choose('media','quick',mode,{multiSource:true}),review);
    assert.equal(choose('critical','quick',mode),'max');
    assert.notEqual(choose('review','max',mode),'deep');
  }
});
test('catalog gaps and family overrides cannot silently defeat review limits', () => {
  const r = {agent:'gemini',minimum:'hard'};
  assert.throws(() => verifyChoice(r,{family:'hydrogen',effort:'xhigh'},'hydrogen'));
  assert.throws(() => verifyChoice(r,{family:'neon',effort:'low'}));
  assert.doesNotThrow(() => verifyChoice(r,{family:'neon',effort:'high'}));
  assert.throws(() => verifyChoice({agent:'codex',minimum:'hard'},{family:'astra',effort:'medium'}));
});
test('video routing, quota and read-only boundaries', async () => {
  const both = {mode:'normal',slack:0};
  const req = (needs, cq=both) => route({agent:'auto', tier:'standard',kind:'media',needs,quotasOverride:{codex:cq,gemini:both}});
  assert.equal((await req({video:true})).agent,cfg.codex.video_families.length?'codex':'gemini');
  assert.equal((await req({video:true},{mode:'blocked',blocked:true})).agent,'gemini');
  assert.equal((await req({video:true,specialist:true})).agent,'gemini');
  await assert.rejects(req({video:true,write:true}));
});
test('require matched source, real frames, and audio for soundtracks', () => {
  const event = (tool,args,result) => JSON.stringify({type:'item.completed',item:{type:'mcp_tool_call',server:'codex_apps',tool:'video_understanding.'+tool,arguments:args,result,status:'completed'}});
  const meta = has_audio => event('get_metadata',{path:'a.mp4'},{structured_content:{source_ref:'ref',has_audio}});
  const view = (ref,...types) => event('video_view',{source_ref:ref},{content:types.map(type=>({type}))});
  const check = (m,v,answer='ok',files=['a.mp4']) => videoEvidence(m+'\n'+v,files,answer);
  const av = view('ref','image','audio');
  assert.equal(check(meta(true),av)[0].audio,true);
  assert.equal(check(meta(false),view('ref','image'))[0].frames,1);
  assert.throws(() => check(meta(true),view('ref','image')), /有声源未收到音轨/);
  assert.throws(() => check(meta(false),av,'VIDEO_UNREADABLE upload failed'), /上传或网络异常/);
  assert.equal(check(meta(false),view('ref','image'),'源片无音轨')[0].has_audio,false);
  assert.throws(() => verifyChoice({agent:'gemini',minimum:'hard',tier:'max'}, {family:'neon',effort:'high'}), /未自动降低/);
  assert.throws(() => check(meta(true),view('other','image','audio')));
  assert.throws(() => check(meta(true),av,'**VIDEO_UNREADABLE**'));
  assert.throws(() => check(meta(true),av,'ok',['a.mp4','b.mp4']));
  assert.throws(() => check(meta(false),view('ref','text')));
});

test('unversioned Gemini ids and ordered family fallback', () => {
  assert.deepEqual(parseGeminiId('gemini-helium-xhigh'), { ver:'0', fam:'helium', eff:'xhigh' });
  assert.deepEqual(parseGeminiId('gemini-4.1-hydrogen-high'), { ver:'4.1', fam:'hydrogen', eff:'high' });
  assert.equal(parseGeminiId('gemini-pro-orchestrator'), null);
  const fam = (f, ...e) => ({ version:'4', efforts:Object.fromEntries(e.map(x => [x, f + '-' + x])) });
  const all = { helium:fam('helium','high','xhigh'), hydrogen:fam('hydrogen','high','xhigh'), neon:fam('neon','high','xhigh') };
  assert.equal(pickModel('gemini', all, 'standard').model, 'helium-high');
  assert.equal(pickModel('gemini', { ...all, helium:fam('helium','high') }, 'deep').model, 'hydrogen-xhigh');
  assert.equal(pickModel('gemini', { hydrogen:all.hydrogen, neon:all.neon }, 'standard').model, 'hydrogen-high');
  assert.equal(pickModel('gemini', all, 'hard').model, 'neon-high');
  assert.throws(() => pickModel('gemini', { helium:all.helium }, 'hard'));
});
test('chosen tier, model and minimum agree for every Gemini kind and quota mode', () => {
  const fam = (...e) => ({ version:'4', efforts:Object.fromEntries(e.map(x => [x, x])) });
  const all = { helium:fam('low','high','xhigh'), hydrogen:fam('low','high','xhigh'), neon:fam('low','high','xhigh') };
  for (const kind of ['write','research','media','creative','cross-check','review','workflow','multi-source','video-review','critical'])
    for (const tier of ['quick','standard','deep','hard','max'])
      for (const mode of ['normal','burn','save','blocked'])
        for (const needs of [{}, { compare:true }, { multiSource:true }]) {
          const c = chooseTier('gemini', 'auto', kind, tier, needs, mode);
          assert.doesNotThrow(() => verifyChoice({ agent:'gemini', minimum:c.minimum, tier:c.tierUsed }, pickModel('gemini', all, c.tierUsed, kind)), [kind, tier, mode].join('/'));
        }
  // 复杂家族也不能用低强度顶日常下限；日常家族照旧按自己的下限核对
  assert.throws(() => verifyChoice({ agent:'gemini', minimum:'deep' }, { family:'neon', effort:'low' }));
  assert.throws(() => verifyChoice({ agent:'gemini', minimum:'deep' }, { family:'helium', effort:'high' }));
});
test('formal video review prefers Gemini, plain video keeps Codex', async () => {
  const q = { mode:'normal', slack:0 };
  const go = (kind, quotas = { codex:q, gemini:q }) => route({ agent:'auto', tier:'hard', kind, needs:{ video:true }, quotasOverride:quotas });
  assert.equal((await go('video-review')).agent, 'gemini');
  assert.equal((await go('media')).agent, 'codex');
  assert.equal((await go('video-review', { codex:q, gemini:{ mode:'blocked', blocked:true, slack:0 } })).agent, 'codex');
});
test('text decoding, log tail and tool error summary', () => {
  assert.equal(decodeText(Buffer.from([0xd6,0xd0,0xce,0xc4])), '中文');
  assert.equal(decodeText(Buffer.from('\ufeff中文')), '中文');
  assert.equal(decodeText(Buffer.concat([Buffer.from([0xff,0xfe]), Buffer.from('中文','utf16le')])), '中文');
  assert.throws(() => decodeText(Buffer.from([0x25,0x50,0,1,0xff])), /不是可识别/);
  const f = path.join(os.tmpdir(), 'ma-tail-' + process.pid + '.txt');
  fs.writeFileSync(f, 'first line\nsecond\nthird\n');
  try { assert.equal(readTail(f, 10), 'third\n'); assert.equal(readTail(f), 'first line\nsecond\nthird\n'); } finally { fs.unlinkSync(f); }
  const bad = JSON.stringify({ item:{ type:'mcp_tool_call', status:'failed', tool:'video_understanding.get_metadata', error:{ message:'failed to upload x: (connect, id=1): error sending request' } } });
  assert.equal(videoToolErrors(bad + '\n' + bad), 'get_metadata 上传失败（连接超时）×2');
});
test('explicit effort finds the fallback family; permission refusals are not network errors', () => {
  const cat = { helium:{ version:'0', efforts:{ high:'he-high' } }, hydrogen:{ version:'4', efforts:{ high:'hy-high', xhigh:'hy-xhigh' } } };
  assert.equal(pickModel('gemini', cat, 'standard', 'write', undefined, 'xhigh').model, 'hy-xhigh');
  assert.throws(() => videoEvidence('', ['a.mp4'], 'VIDEO_UNREADABLE 没有权限上传'), /读取权限不足/);
});
test('audio arriving on a later page still counts', () => {
  const ev = (tool, args, result) => JSON.stringify({ type:'item.completed', item:{ type:'mcp_tool_call', server:'codex_apps', tool:'video_understanding.' + tool, arguments:args, result, status:'completed' } });
  const meta = ev('get_metadata', { path:'a.mp4' }, { structured_content:{ source_ref:'r', has_audio:true } });
  const page = (status, ...t) => ev('video_view', { source_ref:'r' }, { content:[{ type:'text', text:JSON.stringify({ window_seconds:[0,24], audio_status:status }) }, ...t.map(type => ({ type }))] });
  assert.throws(() => videoEvidence([meta, page('pending','image')].join('\n'), ['a.mp4'], 'ok'), /未收到音轨/);
  assert.equal(videoEvidence([meta, page('pending','image'), page('present','image','audio')].join('\n'), ['a.mp4'], 'ok')[0].audio, true);
});
test('Claude reserve line', () => {
  const q = r => ({ known:true, windows:[{ window:'5h', remaining:r, resets_at:Date.now()+3600e3, length_ms:5*3600e3 }, { window:'week', remaining:90, resets_at:Date.now()+100*3600e3, length_ms:168*3600e3 }] });
  assert.equal(claudeAdvice(q(29)).mode, 'offload');
  assert.equal(claudeAdvice(q(60)).mode, 'normal');
  assert.equal(claudeAdvice({ ...q(60), stale:true }).mode, 'stale');
});
test('stop hook only blocks important, undelegated work', () => {
  const hook = fileURLToPath(new URL('./hooks/delegate-stop.mjs', import.meta.url));
  const run = (calls) => {
    const f = path.join(os.tmpdir(), 'ma-hook-' + process.pid + '.jsonl'), ts = new Date(Date.now() + 60000).toISOString();
    const all = [...calls, ...Array(8).fill({ name:'Read', input:{} })];
    fs.writeFileSync(f, [{ type:'user', timestamp:ts, message:{ content:'改一下' } }, ...all.map((c, i) => ({ type:'assistant', timestamp:ts, message:{ content:[{ type:'tool_use', id:'t' + i, ...c }] } }))].map(x => JSON.stringify(x)).join('\n'));
    try { return spawnSync(process.execPath, [hook], { input:JSON.stringify({ transcript_path:f, session_id:'test-' + process.pid }), encoding:'utf8' }).stdout.includes('"block"'); } finally { fs.unlinkSync(f); }
  };
  const w = (file_path, n = 10) => ({ name:'Write', input:{ file_path, content:'x'.repeat(n) } });
  assert.equal(run([]), false);
  assert.equal(run([w('D:/p/a.js')]), false);
  assert.equal(run([w('D:\\work\\Temp\\x\\a.js', 9000)]), false);
  assert.equal(run([w('D:/p/a.js', 4000)]), true);
  assert.equal(run([w('D:/p/a.js'), w('D:/p/b.js'), w('D:/p/c.js')]), true);
  assert.equal(run([w('D:/p/CLAUDE.md')]), true);
  const sc = (n) => ({ name:'Bash', input:{ command:`echo ${n} > D:/p/same.json` } });
  assert.equal(run([sc(1), sc(2), sc(3)]), false);
  assert.equal(run([{ name:'SendUserFile', input:{} }]), true);
  assert.equal(run([{ name:'Bash', input:{ command:'git commit -m x' } }]), true);
  assert.equal(run([{ name:'Bash', input:{ command:'echo 1 > D:/work/Temp/a/x.json' } }]), false);
});

test('creative code visuals stay with Claude unless its quota is tight', () => {
  for (const k of ['motion', 'film', '3d'])
    for (const mode of ['normal', 'stale', 'unknown']) assert.throws(() => normalizeKind(k, 'hard', 'auto', mode), /由 Claude 主做/);
  assert.throws(() => normalizeKind('motion', 'hard', 'auto', 'stale'), /claude-save/);
  const off = normalizeKind('film', 'standard', 'auto', 'offload');
  assert.deepEqual([off.kind, off.tier, off.agent], ['frontend', 'hard', 'codex']);
  assert.equal(normalizeKind('3d', 'max', 'auto', 'offload').tier, 'max');
  assert.match(off.note, /验收仍由 Claude/);
  // 指定 agent 时照常出备选稿
  for (const a of ['codex', 'gemini', 'both']) {
    const { kind, tier, agent } = normalizeKind('motion', 'standard', a, 'offload');
    assert.deepEqual([kind, tier, agent], ['motion', 'hard', a]);
  }
  // 照设计实现的页面不受影响；海报版式类即使额度紧也不自动外派
  for (const mode of ['normal', 'offload']) {
    const ui = normalizeKind('ui', 'hard', 'auto', mode);
    assert.deepEqual([ui.kind, ui.agent], ['frontend', 'auto']);
    assert.throws(() => normalizeKind('design', 'hard', 'auto', mode));
  }
});

test('sleep does not count toward the time limit', () => {
  // 时钟和定时器都是假的，手动一格一格走，不受机器快慢影响
  const rig = (ms) => {
    let t = 0, next = null, fired = 0;
    const timer = awakeTimer(ms, () => { fired++; }, { now: () => t, later: (f, d) => { next = { f, d }; return next; }, cancel: () => { next = null; } });
    return { timer, fired: () => fired, pending: () => !!next, step: (extra = 0) => { const n = next; next = null; t += n.d + extra; n.f(); } };
  };
  const a = rig(20000);
  a.step(); a.step();
  a.step(80 * 60000);
  assert.equal(a.fired(), 0);
  assert.equal(a.timer.usedMs(), 10000);
  assert.ok(a.timer.sleptMs() >= 80 * 60000);
  a.step();
  assert.equal(a.fired(), 0);
  a.step();
  assert.equal(a.fired(), 1);
  assert.equal(a.pending(), false);
  const b = rig(20000);
  b.step(); b.timer.stop();
  assert.equal(b.pending(), false);
  assert.equal(b.fired(), 0);
});

test('timeout ends the whole process tree', { skip: process.platform !== 'win32' }, async () => {
  const grand = 'setInterval(()=>{},1000)';
  const code = `const c=require('child_process').spawn(process.execPath,['-e',${JSON.stringify(grand)}],{stdio:'ignore'});console.log(c.pid);setInterval(()=>{},1000)`;
  const r = await sh(process.execPath, ['-e', code], { timeoutMs: 1500 });
  assert.equal(r.killed, true);
  const pid = Number(r.out.trim());
  assert.ok(pid > 0);
  await new Promise((ok) => setTimeout(ok, 300));
  assert.throws(() => process.kill(pid, 0));
});

test('Gemini video limit floor and proxy errors', () => {
  assert.equal(geminiLimit(280, 1), 600);
  assert.equal(geminiLimit(1800, true), 1800);
  assert.equal(geminiLimit(280, 0), 280);
  assert.equal(TRANSIENT_RE.test('proxyconnect tcp: dial tcp 127.0.0.1: connectex'), true);
  assert.equal(TRANSIENT_RE.test('Individual quota reached'), false);
  assert.equal(PERMANENT_RE.test('proxyconnect tcp: 407 Proxy Authentication Required'), true);
  assert.equal(PERMANENT_RE.test('proxyconnect tcp: dial tcp 127.0.0.1:8080: connectex'), false);
});
