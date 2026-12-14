#!/usr/bin/env node
/**
 * 自检：为什么我没收到推送？
 *
 *   node doctor.mjs              # 全部检查（不发送消息）
 *   node doctor.mjs --send-test  # 额外真发一条测试消息
 *
 * 退出码 0 = 全部通过，1 = 有硬错误。
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { here, loadConfig, fetchIcs, parseEvents, buildItems, sendTelegram } from './core.mjs';

const args = process.argv.slice(2);
const sendTest = args.includes('--send-test');

const pass = [];
const warn = [];
const bad = [];
const ok = (m) => pass.push(m);
const note = (m) => warn.push(m);
const fail = (m) => bad.push(m);

function head(t) {
  console.log('\n' + t);
}

// ── 1. Node ──────────────────────────────────────────────
head('[1] Node.js');
const major = Number(process.versions.node.split('.')[0]);
if (major >= 22) ok(`Node ${process.versions.node}`);
else if (major >= 20) note(`Node ${process.versions.node} —— 能用，但建议 22+（部分功能依赖 node:sqlite）`);
else fail(`Node ${process.versions.node} —— 太旧，请装 Node 22+（https://nodejs.org）`);

// ── 2. 配置 ─────────────────────────────────────────────
head('[2] config.json');
let config = null;
try {
  config = await loadConfig();
  ok('config.json 存在且能解析');
} catch (e) {
  if (e?.friendly) {
    const body = e.message
      .split('\n')
      .map((l) => l.replace(/^\s*❌\s*/, '').trimEnd())
      .filter((l) => l.trim())
      .join('\n      ');
    fail(body);
  } else fail(`读不到 config.json：${e.message}\n     先跑 setup.cmd，或复制 config.example.json 改名后填值`);
}

if (config) {
  const ics = String(config.icsUrl ?? '');
  if (!ics.startsWith('http')) fail('icsUrl 不是网址');
  else if (/YOUR_|REPLACE_/.test(ics)) fail('icsUrl 还是占位符，请换成你自己的日历导出链接');
  else if (!/authtoken=/.test(ics)) note('icsUrl 里没有 authtoken —— 确认是不是真的导出链接');
  else ok('icsUrl 格式正常');

  const tok = String(config.telegram?.token ?? '');
  if (!/^\d+:.+/.test(tok)) fail('telegram.token 格式不对（应该是 数字:字母串）');
  else if (/REPLACE/.test(tok)) fail('telegram.token 还是占位符');
  else ok('telegram.token 格式正常');

  const chat = String(config.telegram?.chatId ?? '');
  if (!chat || /REPLACE/.test(chat)) fail('telegram.chatId 还没填');
  else if (chat.startsWith('-')) note(`chatId ${chat} 是群/频道 id —— 通常你应该用私聊 id（正数）`);
  else ok(`telegram.chatId = ${chat}`);
}

// ── 3. 日历 ─────────────────────────────────────────────
head('[3] PutraBLAST 日历');
if (config?.icsUrl && !/YOUR_|REPLACE_/.test(String(config.icsUrl))) {
  try {
    const ics = await fetchIcs(config.icsUrl, { maxAgeMs: 0 });
    if (!ics || ics.length < 50) fail('拿回来的内容是空的');
    else {
      const events = parseEvents(ics);
      ok(`拉取成功，解析出 ${events.length} 个日历事件`);
      if (!events.length) fail('日历里没有事件 —— 链接可能过期，或选错了日历');
      const items = buildItems(events, config);
      const byKind = {};
      for (const it of items) byKind[it.kindLabel || '其他'] = (byKind[it.kindLabel || '其他'] ?? 0) + 1;
      ok(`归一化后 ${items.length} 条待办：${Object.entries(byKind).map(([k, v]) => `${k} ${v}`).join('，') || '（无）'}`);
      const upcoming = items.filter((it) => it.when >= new Date());
      if (!upcoming.length) note('未来没有任何待办 —— 推送会是空的，不一定算错');
    }
  } catch (e) {
    fail(`拉取失败：${e.message}\n     常见原因：链接过期（回 PB 重新生成一次）、网络要代理、或 authtoken 复制不全`);
  }
} else {
  note('跳过（icsUrl 未配置）');
}

// ── 4. Telegram ─────────────────────────────────────────
head('[4] Telegram');
if (config?.telegram?.token && !/REPLACE/.test(String(config.telegram.token))) {
  try {
    const r = await fetch(`https://api.telegram.org/bot${config.telegram.token}/getMe`, {
      signal: AbortSignal.timeout(15000),
    }).then((x) => x.json());
    if (r.ok) ok(`bot 可用：@${r.result.username}`);
    else fail(`getMe 失败 ${r.error_code}：${r.description} —— token 可能已失效`);
  } catch (e) {
    fail(`连不上 Telegram：${e.message}`);
  }

  if (sendTest && !bad.length) {
    try {
      await sendTelegram(config.telegram.token, config.telegram.chatId, '✅ 测试消息：pushing works.');
      ok('测试消息已发出 —— 去 Telegram 看看有没有收到');
    } catch (e) {
      fail(`发送失败：${e.message}\n     常见原因：没有先给 bot 发过 /start（Telegram 不允许 bot 主动私聊陌生人）`);
    }
  }
} else {
  note('跳过（token 未配置）');
}

// ── 5. 运行时 ───────────────────────────────────────────
head('[5] 落盘与新鲜度');
try {
  const plan = JSON.parse(await readFile(join(here, 'plan.json'), 'utf8'));
  const items = plan.items ?? [];
  const todo = items.filter((x) => x.status === 'todo' && !x.stale).length;
  ok(`plan.json 有 ${todo} 条待办（共 ${items.length} 条）`);
  const age = (Date.now() - Date.parse(plan.updatedAt)) / 3600_000;
  if (!Number.isFinite(age)) note('plan.updatedAt 不可读');
  else if (age > 48) note(`台账 ${age.toFixed(1)} 小时没同步 —— 定时任务可能没在跑`);
  else ok(`台账 ${age.toFixed(1)} 小时前同步过`);
} catch {
  note('还没有 plan.json —— 先跑一次 node plan.mjs --sync');
}

// ── 汇总 ────────────────────────────────────────────────
console.log('\n' + '─'.repeat(52));
for (const m of pass) console.log('  ✅ ' + m);
for (const m of warn) console.log('  ⚠️  ' + m);
for (const m of bad) console.log('  ❌ ' + m);
console.log('─'.repeat(52));
console.log(`  ${pass.length} 通过 / ${warn.length} 提示 / ${bad.length} 错误`);
if (bad.length) {
  console.log('\n  先修 ❌ 那几项，其余不用管。');
  process.exit(1);
}
console.log('\n  看起来没问题。跑一下 `node pb-digest.mjs --dry` 看推送内容。\n');
process.exit(0);
