#!/usr/bin/env node
/**
 * 交互式安装：填配置 → 拉日历 → 发一条测试消息 → 注册每日定时任务。
 *
 *   node setup.mjs                      # 向导
 *   node setup.mjs --no-task            # 只写配置，不注册计划任务
 *   node setup.mjs --ics URL --token T   # 非交互（给 agent 用）
 *   node setup.mjs ... --chat 123456     # 跳过自动探测 chat id
 *
 * 跑完会生成 config.json（已在 .gitignore 里，不会被提交）。
 */
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { here } from './core.mjs';

const args = process.argv.slice(2);
const getArg = (n) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : null;
};
const noTask = args.includes('--no-task');

const API = (tok) => `https://api.telegram.org/bot${tok}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const rl = createInterface({ input: process.stdin, output: process.stdout });
const ask = async (q, dflt = '') => {
  const a = (await rl.question(dflt ? `${q} [${dflt}] ` : `${q} `)).trim();
  return a || dflt;
};

console.log('');
console.log('=== PutraBLAST 待办推送 · 安装向导 ===');
console.log('需要三样东西：日历导出链接、Telegram bot token、你的 chat id（最后一步自动探测）');
console.log('');

// ── 1. 日历链接 ──────────────────────────────────────────
let ics = getArg('--ics');
if (!ics) {
  console.log('【1/3】日历导出链接');
  console.log('  PB 网页 → 右上角头像 → Calendar/日历 → 拉到页面底部 → "Export calendar"');
  console.log('  或者直接打开这个页面找到自己的 ICS 链接：');
  console.log('  https://putrablastdk.upm.edu.my/calendar/export.php');
  console.log('  链接长这样：.../export_execute.php?userid=12345&authtoken=abcdef...');
  ics = await ask('粘贴链接：');
}
ics = ics.trim();
if (!/export_execute\.php/.test(ics)) {
  console.error('❌ 这不像日历导出链接（应该包含 export_execute.php?userid=...&authtoken=...）');
  process.exit(1);
}

// ── 2. bot token ────────────────────────────────────────
let token = getArg('--token');
if (!token) {
  console.log('');
  console.log('【2/3】Telegram bot');
  console.log('  1. Telegram 里搜索 @BotFather → 发 /newbot → 给它起个名字');
  console.log('  2. 它会回你一行 `Use this token to access the HTTP API:` 后面的字符串');
  token = await ask('粘贴 token：');
}
token = token.trim();
if (!/^\d+:.+/.test(token)) {
  console.error('❌ token 格式不对（应该是 数字:字母串）');
  process.exit(1);
}

const me = await fetch(`${API(token)}/getMe`, { signal: AbortSignal.timeout(15000) }).then((r) => r.json());
if (!me.ok) {
  console.error(`❌ token 无效：${me.error_code} ${me.description}`);
  process.exit(1);
}
console.log(`   ✓ bot 是 @${me.result.username}`);

// ── 3. chat id ──────────────────────────────────────────
let chat = getArg('--chat');
if (!chat) {
  console.log('');
  console.log('【3/3】你的 chat id');
  console.log(`  现在打开 Telegram，给 @${me.result.username} 发一条消息（内容随便，比如 /start）`);
  await ask('发完按回车，我自动探测：');
  let found = null;
  for (let i = 0; i < 10 && !found; i++) {
    const r = await fetch(`${API(token)}/getUpdates?timeout=5`, { signal: AbortSignal.timeout(20000) }).then((x) => x.json());
    if (r.ok) {
      for (const u of r.result ?? []) {
        const m = u.message;
        if (m?.chat?.id) found = String(m.chat.id);
      }
    }
    if (!found) {
      console.log(`   还没收到…（${i + 1}/10）`);
      await sleep(2000);
    }
  }
  if (!found) {
    console.error('❌ 探测不到。手动办法：浏览器打开');
    console.error(`   ${API(token)}/getUpdates`);
    console.error('   在返回的 JSON 里找 "chat":{"id": 数字 —— 那个数字就是。');
    process.exit(1);
  }
  chat = found;
  console.log(`   ✓ chat id = ${chat}`);
}

// ── 写配置 ──────────────────────────────────────────────
const tpl = JSON.parse(await readFile(join(here, 'config.example.json'), 'utf8'));
tpl.icsUrl = ics;
tpl.telegram.token = token;
tpl.telegram.chatId = chat;
await writeFile(join(here, 'config.json'), JSON.stringify(tpl, null, 2) + '\n', 'utf8');
console.log('');
console.log('✓ 已写入 config.json');

// ── 首次同步 ────────────────────────────────────────────
const run = (script, extra = []) =>
  new Promise((res) => {
    execFile(process.execPath, [join(here, script), ...extra], { cwd: here, timeout: 180000 }, (e, out, err) =>
      res({ ok: !e, out: String(out || ''), err: String(err || '') }),
    );
  });

console.log('');
console.log('→ 同步台账…');
const sync = await run('plan.mjs', ['--sync']);
console.log(sync.ok ? '  ✓ 台账已生成' : '  ❌ 同步失败：' + (sync.err || sync.out).slice(-300));

// ── 测试推送 ────────────────────────────────────────────
console.log('→ 发一条测试消息…');
const test = await run('pb-digest.mjs', ['--dry']);
if (test.out.trim()) {
  console.log('  推送预览（前 400 字）：');
  console.log('  ' + test.out.trim().split('\n').slice(0, 12).join('\n  ').slice(0, 900));
}
const real = await run('pb-digest.mjs', ['--force']);
console.log(real.ok ? '  ✓ 已发出，去 Telegram 看看' : '  ⚠️  发送失败（多半是没给 bot 发过 /start）：' + (real.err || real.out).slice(-200));

// ── 定时任务 ────────────────────────────────────────────
if (!noTask) {
  console.log('');
  const when = await ask('每天几点推送？24 小时制，直接回车跳过定时任务', '08:00');
  if (when) {
    const script = join(here, 'pb-digest.mjs').replace(/\//g, '\\');
    const ps = [
      `$a = New-ScheduledTaskAction -Execute '${process.execPath.replace(/'/g, "''")}' -Argument '${script.replace(/'/g, "''")} --force'`,
      `$t = New-ScheduledTaskTrigger -Daily -At '${when}'`,
      `$s = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 10)`,
      `Register-ScheduledTask -TaskName 'PBDigest' -Action $a -Trigger $t -Settings $s -Force | Out-Null`,
      `'registered'`,
    ].join('; ');
    execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], (e, out) => {
      if (e || !/registered/.test(out)) {
        console.log('  ⚠️  计划任务没建成功。手动办法：任务计划程序里新建一个每日任务，程序填：');
        console.log(`     "${process.execPath}"`);
        console.log(`     参数填： "${join(here, 'pb-digest.mjs')}" --force`);
      } else {
        console.log(`  ✓ 已注册计划任务 PBDigest，每天 ${when} 推送`);
        console.log('     改时间/删除：任务计划程序 → PBDigest → 删除，或重新跑 setup.mjs');
      }
    });
  }
}

rl.close();
console.log('');
console.log('完事了。以后想查状态：node doctor.mjs');
console.log('');
