#!/usr/bin/env node
/**
 * 计划台账 plan.json —— 所有推送的唯一数据源，可查可追溯。
 *
 *   node plan.mjs --sync       # 从 PB 日历 + 手动待办 重建台账（保留历史与状态）
 *   node plan.mjs --list       # 打印台账
 *   node plan.mjs --done <id>  # 标记完成（保留记录）
 *   node plan.mjs --undo <id>  # 撤销完成
 *   node plan.mjs --stats      # 只打印统计
 *
 * 每条记录都带：来源(source)、计划时间(plannedAt)、真实截止(dueAt)、证据(evidence)、
 * 首次/最近出现时间、以及每次变化的 history。
 */
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { here, loadConfig, fetchIcs, parseEvents, buildItems, courseLabel, applyGlossary } from './core.mjs';

const PLAN = join(here, 'plan.json');
const args = process.argv.slice(2);

async function loadPlan() {
  try { return JSON.parse(await readFile(PLAN, 'utf8')); } catch { return { version: 1, items: [], stats: {}, history: [] }; }
}

function fingerprint(it) {
  return `${it.title}`;
}

async function sync() {
  const cfg = await loadConfig();
  const now = new Date();
  const plan = await loadPlan();
  const prev = new Map(plan.items.map((x) => [x.fp, x]));

  // 1) PB 日历
  const icsEvents = parseEvents(await fetchIcs(cfg.icsUrl, { maxAgeMs: 10 * 60 * 1000 }));
  const icsItems = buildItems(icsEvents, { ...cfg, manualTodos: [] });

  const incoming = [];
  for (const it of icsItems) {
    incoming.push({
      source: 'pb-calendar',
      title: applyGlossary(it.title),
      rawTitle: it.rawTitle,
      course: it.course ?? null,
      emoji: it.emoji,
      kindLabel: it.kindLabel,
      plannedAt: it.when.toISOString(),
      dueAt: it.when.toISOString(),
      openAt: null,
      link: it.link ?? null,
      evidence: 'PB 日历（ICS）',
      repeatCount: it.repeatCount ?? 1,
      lastWhen: it.lastWhen ? it.lastWhen.toISOString() : null,
    });
  }
  // 2) 手动待办（来自总结/群聊/我）
  for (const m of cfg.manualTodos ?? []) {
    incoming.push({
      source: m.source ?? 'manual',
      title: applyGlossary(m.title) + (m.aiGenerated ? '（AI 建议）' : ''),
      rawTitle: m.title,
      course: m.course ? (courseLabel(m.course, cfg) || m.course) : null,
      emoji: '📌',
      kindLabel: '手动',
      plannedAt: m.when,
      dueAt: m.aiGenerated ? null : (m.dueAt === undefined ? m.when : m.dueAt),
      openAt: m.openAt ?? null,
      prereq: m.prereq ?? [],
      needSubmit: m.needSubmit,
      link: m.link ?? null,
      evidence: m.aiGenerated ? 'AI 课堂总结（非老师布置）' : (m.evidence ?? '手动/总结'),
      repeatCount: 1,
    });
  }

  // 3) PB 课程活动（脚本直接从课程页解析出的未完成/未解锁项）
  try {
    const act = JSON.parse(await readFile(join(here, 'activity-items.json'), 'utf8'));
    const acts = act.items ?? [];
    // 链条补全开放时间：没有 availableAfter 但有前置的，继承前置的开放时间
    const byName = new Map(acts.map((a) => [a.name, a]));
    const chainedOpen = (a, depth = 0) => {
      if (a.availableAfter) return a.availableAfter;
      const pre = a.prereq ? byName.get(a.prereq) : null;
      if (!pre || depth > 5) return null;
      return chainedOpen(pre, depth + 1);
    };
    for (const a of acts) {
      a._open = chainedOpen(a);
    }
    // 老师口头/群里给出的真实截止（PB 只配了「前置」，没有 due date，只能外部补）
    const dueRules = (cfg.activityDue ?? []).filter((r) => r && r.dueAt);
    const dueFor = (a) => {
      for (const r of dueRules) {
        if (r.course && r.course !== a.code) continue;
        try { if (new RegExp(r.match ?? '.', 'i').test(a.name)) return r; } catch {}
      }
      return null;
    };
    for (const a of acts) {
      const title = applyGlossary(a.name);
      const rule = dueFor(a);
      // PB 日历里已经有这条作业（"... is due"）时，就不再重复列一条活动——日历那条带精确截止
      {
        const key = String(a.name || '').toUpperCase().replace(/\s+/g, ' ').trim();
        const covered = key.length >= 8 && icsItems.some((it) =>
          String(it.rawTitle || it.title || '').toUpperCase().replace(/\s+/g, ' ').includes(key));
        if (covered) continue;
      }
      incoming.push({
        source: 'pb-activity',
        title,
        rawTitle: a.name,
        course: a.code,
        emoji: a.locked ? '🔒' : '📌',
        kindLabel: a.locked ? '未解锁' : '活动',
        plannedAt: a._open ?? now.toISOString(),
        dueAt: rule ? new Date(rule.dueAt).toISOString() : null,
        dueNote: rule?.note ?? null,
        openAt: a._open ?? null,
        noStartTime: !a._open,
        prereq: a.prereq ? [applyGlossary(a.prereq)] : [],
        needSubmit: /REFLECTION|ASSIGNMENT|SUBMISSION/i.test(a.name),
        link: null,
        evidence: rule ? 'PB 课程页 + 老师群消息（截止）' : 'PB 课程页（脚本解析）',
        repeatCount: 1,
      });
    }
  } catch {}

  const items = [];
  for (const inc of incoming) {
    const fp = fingerprint(inc);
    inc.fp = fp;
    const old = prev.get(fp);
    if (old) {
      inc.status = old.status ?? 'todo';
      inc.firstSeen = old.firstSeen;
      inc.history = old.history ?? [];
      const changed = old.plannedAt !== inc.plannedAt || old.dueAt !== inc.dueAt;
      if (changed) {
        inc.history.push({ at: now.toISOString(), from: { plannedAt: old.plannedAt, dueAt: old.dueAt }, to: { plannedAt: inc.plannedAt, dueAt: inc.dueAt } });
      }
    } else {
      inc.status = 'todo';
      inc.firstSeen = now.toISOString();
      inc.history = [{ at: now.toISOString(), event: 'created' }];
    }
    inc.lastSeen = now.toISOString();
    items.push(inc);
  }
  // 已消失的（日历不再返回）保留但标记 stale，不删
  for (const [fp, old] of prev) {
    if (items.some((x) => x.fp === fp)) continue;
    if (Date.now() - new Date(old.lastSeen ?? 0).getTime() > 2 * 86400_000) continue;
    old.stale = true;
    old.lastSeen = now.toISOString();
    items.push(old);
  }

  // 同标题去重：优先级 pb-calendar > pb-activity > manual > 其他
  const PRIORITY = { 'pb-calendar': 3, 'pb-activity': 2, manual: 1 };
  const byTitle = new Map();
  for (const it of items) {
    const key = String(it.title).replace(/\s+/g, '');
    const prev = byTitle.get(key);
    if (!prev) { byTitle.set(key, it); continue; }
    const pv = PRIORITY[prev.source] ?? 0;
    const nv = PRIORITY[it.source] ?? 0;
    if (nv > pv) byTitle.set(key, it);
  }
  items.length = 0;
  items.push(...byTitle.values());

  // stale 清理：同标题已经有活跃条目时，旧的 stale 副本丢弃
  const activeTitles = new Set(items.filter((x) => !x.stale).map((x) => x.title));
  const kept = items.filter((x) => !(x.stale && activeTitles.has(x.title)));
  items.length = 0;
  items.push(...kept);

  // 前置没做完的标 🔒：PB 现在只看「前置完成」不看日期，所以不能用 openAt 判断
  const key0 = (t) => String(t ?? '').replace(/\s+/g, '');
  const doneKeys = new Set(items.filter((x) => x.status === 'done').map((x) => key0(x.title)));
  for (const it of items) {
    const pres = (it.prereq ?? []).map(key0).filter(Boolean);
    if (pres.length && pres.some((p) => !doneKeys.has(p))) it.blockedBy = true;
    else delete it.blockedBy;
  }
  items.sort((a, b) => new Date(a.plannedAt) - new Date(b.plannedAt));

  // 统计：近 24 小时群消息条数（只读库，不调 API）
  let messages24h = 0;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(join(cfg.storage?.dir || here, 'wa.db'), { readOnly: true });
    messages24h = db.prepare('SELECT COUNT(*) n FROM messages WHERE received_at > ?').get(Date.now() - 86400_000).n;
    db.close();
  } catch {}

  const plan2 = {
    version: 1,
    updatedAt: now.toISOString(),
    stats: {
      total: items.length,
      todo: items.filter((x) => x.status === 'todo' && !x.stale).length,
      done: items.filter((x) => x.status === 'done').length,
      stale: items.filter((x) => x.stale).length,
      icsEvents: icsEvents.length,
      manual: (cfg.manualTodos ?? []).length,
      lastSync: now.toISOString(),
      messages24h,
    },
    items,
  };
  await writeFile(PLAN, JSON.stringify(plan2, null, 2), 'utf8');
  console.log(`plan.json 同步完成：${plan2.stats.todo} 条待办 / ${plan2.stats.total} 条记录（日历 ${plan2.stats.icsEvents} 事件 + 手动 ${plan2.stats.manual}）`);
  return plan2;
}

async function setStatus(idOrTitle, status) {
  const plan = await loadPlan();
  const it = plan.items.find((x) => x.id === idOrTitle || x.title === idOrTitle || x.title.includes(idOrTitle));
  if (!it) { console.log('没找到：' + idOrTitle); return; }
  it.status = status;
  it.history = it.history ?? [];
  it.history.push({ at: new Date().toISOString(), event: status });
  plan.updatedAt = new Date().toISOString();
  await writeFile(PLAN, JSON.stringify(plan, null, 2), 'utf8');
  console.log(`${status === 'done' ? '✅ 已完成' : '↩️ 撤销完成'}：${it.title}`);
}

function show(plan) {
  const now = Date.now();
  for (const it of plan.items.filter((x) => x.status === 'todo' && !x.stale)) {
    const p = new Date(it.plannedAt).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    const d = it.dueAt ? new Date(it.dueAt).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—';
    const late = new Date(it.plannedAt).getTime() < now ? ' ⚠️已过' : '';
    console.log(`- ${p}${late}  | 截止 ${d}  | ${it.course ?? '—'} | ${it.title}  [${it.source}]`);
  }
  const done = plan.items.filter((x) => x.status === 'done');
  if (done.length) console.log(`\n（已完成 ${done.length} 条）`);
}

try {
if (args.includes('--sync')) {
  const plan = await sync();
  if (args.includes('--list')) show(plan);
} else if (args.includes('--done')) {
  await setStatus(args[args.indexOf('--done') + 1], 'done');
} else if (args.includes('--undo')) {
  await setStatus(args[args.indexOf('--undo') + 1], 'todo');
} else {
  const plan = await loadPlan();
  if (!plan.items?.length) {
    console.log('台账是空的（还没同步过，或者都做完了）。重建一次： node plan.mjs --sync');
  } else if (args.includes('--stats')) console.log(JSON.stringify(plan.stats ?? {}, null, 2));
  else show(plan);
}
} catch (e) {
  if (e?.friendly) { console.error(e.message); process.exit(1); }
  throw e;
}
