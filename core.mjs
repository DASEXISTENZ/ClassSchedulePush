#!/usr/bin/env node
/**
 * PutraBLAST 核心：拉 ICS → 解析 → 生成待办/上课提醒 → 发送
 * 设计：全程零模型调用；供 CLI（pb-digest.mjs）和常驻调度器（scheduler.mjs）共用。
 */

import { readFile, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const here = dirname(fileURLToPath(import.meta.url));

/** 英文标题 → 中文（glossary.json，按最长匹配） */
export function applyGlossary(text) {
  let out = String(text ?? '');
  try {
    const g = JSON.parse(readFileSync(join(here, 'glossary.json'), 'utf8'));
    const keys = Object.keys(g).filter((k) => !k.startsWith('_')).sort((a, b) => b.length - a.length);
    for (const k of keys) {
      if (out.toUpperCase().includes(k.toUpperCase())) {
        const re = new RegExp(k.replace(/[.*+?^${}()|[\]\\]/g, '\\export const here = dirname(fileURLToPath(import.meta.url));'), 'gi');
        out = out.replace(re, g[k]);
      }
    }
  } catch {}
  return out;
}
const WEEKDAY = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const p2 = (n) => String(n).padStart(2, '0');

/** 常见 Moodle 事件词的词典翻译（不需要模型） */
const PHRASES = [
  [/^LAB ATTENDANCE\b/i, '实验课出勤'],
  [/\bASSESSMENT WEEK (\d+)\s*[:：]\s*(.+?)\s*-\s*SUBMISSION IS DUE/i, (_, w, what) => `第${w}周测评：${what} · 需提交`],
  [/\bSUBMISSION\b\s*(\()?\s*TASK\s*(\d+)\s*(\))?\s*IS DUE/i, (_, __, n) => `任务${n} · 需提交`],
  [/SUBMISSION IS DUE/i, '需提交'],
  [/\bIS DUE\b/i, '截止'],
  [/\bWEEKS? (\d+)\s*[-–]\s*(\d+)/i, (_, a, b) => `第${a}–${b}周`],
  [/\bWEEK (\d+)/i, (_, w) => `第${w}周`],
  [/\bPRONUNCIATION\b/i, '语音'],
  [/\bACADEMIC PRESENTATION\b/i, '学术演示'],
  [/\bPRESENTATION\b/i, '演示'],
  [/\bASSESSMENT\b/i, '测评'],
  [/\bASSIGNMENT\b/i, '作业'],
  [/\bQUIZ\b/i, '小测'],
  [/\bCLASS REPLACEMENT\b/i, '补课'],
  [/\bREPLACEMENT CLASS\b/i, '补课'],
  [/\bMIDTERM\b/i, '期中'],
  [/\bFINAL EXAM\b/i, '期末考试'],
  [/\bEXAM\b/i, '考试'],
  [/\bHOLIDAY\b/i, '假期'],
  [/\bTUTORIAL\b/i, '辅导课'],
  [/\bLAB\b/i, '实验'],
  [/\bTASK\b/i, '任务'],
];

export function classify(raw) {
  const s = String(raw || '');
  if (/LAB ATTENDANCE|ATTENDANCE/i.test(s)) return { emoji: '🧪', label: '考勤' };
  if (/PRESENTATION|DEMO/i.test(s)) return { emoji: '🎤', label: '演示' };
  if (/EXAM|MIDTERM|FINAL/i.test(s)) return { emoji: '🎯', label: '考试' };
  if (/QUIZ/i.test(s)) return { emoji: '✏️', label: '小测' };
  if (/ASSESSMENT|GRADING/i.test(s)) return { emoji: '📊', label: '测评' };
  if (/ASSIGNMENT|SUBMISSION|TASK|HOMEWORK/i.test(s)) return { emoji: '📝', label: '作业' };
  if (/CLASS REPLACEMENT|REPLACEMENT/i.test(s)) return { emoji: '🔁', label: '补课' };
  return { emoji: '📌', label: '' };
}

export function translateSummary(raw) {
  if (!raw) return { text: '(无标题)', translated: false };
  let out = raw;
  let hit = false;
  for (const [re, rep] of PHRASES) {
    if (re.test(out)) { out = out.replace(re, rep); hit = true; }
  }
  out = out.replace(/\s{2,}/g, ' ').trim();
  out = out.replace(/\s*\((第[^)]*)\)/g, '（$1）').replace(/\s*\(/g, '（').replace(/\)/g, '）');
  out = out.replace(/\s+-\s+/g, ' · ');
  out = out.replace(/([\u4e00-\u9fa5])\s+(?=[\u4e00-\u9fa5])/g, '$1');
  out = out.replace(/\s+·\s+/g, ' · ');
  return { text: out, translated: hit };
}

export function courseName(code, courses) {
  if (!code) return null;
  const key = code.split('-')[0].toUpperCase();
  return courses[key] ? `${key} ${courses[key]}` : code;
}

function unfold(text) {
  return text.replace(/\r\n[ \t]/g, '').replace(/\n[ \t]/g, '').split(/\r?\n/);
}

export function parseEvents(ics) {
  const events = [];
  let cur = null;
  for (const line of unfold(ics)) {
    if (line === 'BEGIN:VEVENT') { cur = {}; continue; }
    if (line === 'END:VEVENT') { if (cur) events.push(cur); cur = null; continue; }
    if (!cur) continue;
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const key = line.slice(0, idx).split(';')[0].toUpperCase();
    const value = line.slice(idx + 1);
    if (key === 'SUMMARY') cur.summary = unescapeText(value);
    else if (key === 'DTSTART') cur.start = parseDate(value);
    else if (key === 'DTEND') cur.end = parseDate(value);
    else if (key === 'DUE') cur.due = parseDate(value);
    else if (key === 'CATEGORIES') cur.categories = unescapeText(value);
    else if (key === 'UID') cur.uid = value;
  }
  return events;
}

function unescapeText(v) {
  return v.replace(/\\n/gi, ' ').replace(/\\,/g, ',').replace(/\\;/g, ';').replace(/\\\\/g, '\\').trim();
}

function parseDate(value) {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(value.trim());
  if (!m) return null;
  const [, y, mo, d, hh = '00', mm = '00', ss = '00', z] = m;
  const dt = new Date(`${y}-${mo}-${d}T${hh}:${mm}:${ss}${z ? 'Z' : ''}`);
  return Number.isNaN(dt.getTime()) ? null : dt;
}

export function dayKey(dt) {
  return `${dt.getFullYear()}-${p2(dt.getMonth() + 1)}-${p2(dt.getDate())}`;
}

export function relativeLabel(dt, now) {
  const a = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const b = new Date(dt.getFullYear(), dt.getMonth(), dt.getDate());
  const diff = Math.round((b - a) / 86400000);
  if (diff === 0) return '今天';
  if (diff === 1) return '明天';
  if (diff === 2) return '后天';
  if (diff < 0) return `已过期 ${-diff} 天`;
  return `${diff} 天后`;
}

export async function loadConfig() {
  const file = join(here, 'config.json');
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') {
      throw Object.assign(new Error([
        '',
        '❌ 还没有 config.json',
        '',
        '   第一次用：跑 setup.cmd（向导，会问你日历链接和 bot token）',
        '   手动来：copy config.example.json config.json   然后填值',
        '',
      ].join('\n')), { friendly: true });
    }
    if (e instanceof SyntaxError) {
      throw Object.assign(new Error([
        '',
        '❌ config.json 不是合法 JSON：' + e.message,
        '',
        '   常见原因：少了逗号、多了逗号、引号用了中文引号、或者被编辑器改成了 BOM。',
        '   拿 config.example.json 对照一下结构。',
        '',
      ].join('\n')), { friendly: true });
    }
    throw e;
  }
}

async function loadPlanLedger() {
  try { return JSON.parse(await readFile(join(here, 'plan.json'), 'utf8')); } catch { return null; }
}

export async function loadState(config) {
  try { return JSON.parse(await readFile(join(here, config.stateFile ?? 'state.json'), 'utf8')); } catch { return { seen: {} }; }
}

export async function saveState(config, state) {
  await writeFile(join(here, config.stateFile ?? 'state.json'), JSON.stringify(state, null, 2), 'utf8');
}

/** ICS 缓存：同一个 url 10 分钟内不重复拉 */
const icsCache = { url: '', text: '', at: 0 };
export async function fetchIcs(url, { maxAgeMs = 10 * 60 * 1000 } = {}) {
  if (icsCache.url === url && Date.now() - icsCache.at < maxAgeMs && icsCache.text) return icsCache.text;
  const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 pb-digest/1.0' } });
  if (!res.ok) throw new Error(`ICS 拉取失败 HTTP ${res.status}`);
  const text = await res.text();
  if (!/BEGIN:VCALENDAR/i.test(text)) throw new Error('返回内容不是 ICS（token 可能失效）');
  icsCache.url = url; icsCache.text = text; icsCache.at = Date.now();
  return text;
}

export function buildItems(events, config) {
  const links = config.courseLinks ?? {};
  const out = [];
  for (const ev of events) {
    const isClass = /LAB ATTENDANCE|ATTENDANCE/i.test(ev.summary || '');
    const when = ev.due ?? (isClass ? ev.start : null) ?? ev.start ?? ev.end;
    if (!when) continue;
    const rawCourse = ev.categories?.split(',')[0]?.trim() || null;
    const key = rawCourse ? rawCourse.split('-')[0].toUpperCase() : null;
    const { text } = translateSummary(ev.summary);
    const kind = classify(ev.summary);
    out.push({
      id: ev.uid || `${ev.summary}|${when.toISOString()}`,
      title: text,
      rawTitle: ev.summary ?? '',
      emoji: kind.emoji,
      kindLabel: kind.label,
      when,
      start: ev.start ?? null,
      course: courseName(rawCourse, config.courses ?? {}),
      link: key ? (links[key] || null) : null,
    });
  }
  // 手动待办（PB/日历里没有、但课上或群里提到的）
  for (const m of (config.manualTodos ?? [])) {
    const when = m.when ? new Date(m.when) : null;
    if (!when || Number.isNaN(when.getTime())) continue;
    out.push({
      id: 'manual:' + (m.id ?? m.title),
      title: m.title,
      rawTitle: m.title,
      emoji: m.emoji ?? '📌',
      kindLabel: '手动',
      when,
      start: null,
      course: m.course ?? null,
      link: m.link ?? null,
      manual: true,
    });
  }
  return collapseAttendance(out.sort((a, b) => a.when - b.when));
}

/**
 * 考勤类事件每周一条，太占地方：按「课程 + 标题」合并成一条，
 * 只保留最近的一次，并记下总次数与最后一次时间。
 */
export function collapseAttendance(items) {
  const isAttendance = (it) => /出勤|考勤|attendance/i.test(it.rawTitle ?? it.title ?? '');
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const groups = new Map();
  const kept = [];
  for (const it of items) {
    if (!isAttendance(it)) { kept.push(it); continue; }
    const key = `${it.course ?? ''}|${it.title}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(it);
  }
  for (const [key, list] of groups) {
    list.sort((a, b) => a.when - b.when);
    // 代表项取「今天之后最近的一次」；全都过期就取最后一次
    const upcoming = list.find((x) => x.when >= today);
    const rep = upcoming ?? list[list.length - 1];
    kept.push({
      ...rep,
      repeatCount: list.length,
      firstWhen: list[0].when,
      lastWhen: list[list.length - 1].when,
      repeatIds: list.map((x) => x.id),
    });
  }
  return kept.sort((a, b) => a.when - b.when);
}

export function buildDigest(items, newIds, now, windowDays, doneIds = new Set(), overdue = [], config = {}) {
  if (items.length === 0) return `📅 PutraBLAST\n\n未来 ${windowDays} 天没有带截止时间的事件。`;
  const head = `📅 PutraBLAST 待办 · 未来 ${windowDays} 天（${items.length} 条）`;
  const blocks = [];
  let lastDay = '';
  let lastWeek = '';
  let n = 0;
  const weekStart = (d) => { const x = new Date(d); const w = (x.getDay() + 6) % 7; x.setDate(x.getDate() - w); x.setHours(0,0,0,0); return x; };
  const weekKey = (d) => dayKey(weekStart(d));
  for (const it of items) {
    n += 1;
    const wk = weekKey(it.when);
    if (wk !== lastWeek) {
      lastWeek = wk;
      const ws = weekStart(it.when);
      const we = new Date(ws); we.setDate(we.getDate() + 6);
      const semStart = new Date((config.semesterStart ?? '2026-10-05') + 'T00:00:00');
      const breaks = (config.breakWeeks ?? []).map((d) => new Date(d + 'T00:00:00'));
      const isBreak = breaks.some((b) => b.getTime() === ws.getTime());
      const passedBreaks = breaks.filter((b) => b < ws).length;
      const weekNo = Math.floor((ws - semStart) / (7 * 86400_000)) + 1 - passedBreaks;
      const weekLabel = isBreak ? '假期 ' : (weekNo >= 1 ? `第${weekNo}周 ` : '');
      blocks.push(`\n────────── ${weekLabel}${ws.getMonth() + 1}/${ws.getDate()}–${we.getMonth() + 1}/${we.getDate()} ──────────`);
    }
    const k = dayKey(it.when);
    if (k !== lastDay) {
      lastDay = k;
      const d = it.when;
      blocks.push(`\n▌${d.getMonth() + 1}/${d.getDate()} ${WEEKDAY[d.getDay()]}（${relativeLabel(d, now)}）`);
    }
    const tag = newIds.has(it.id) ? ' 🆕' : '';
    const isDone = doneIds.has(it.id);
    const course = it.course ?? '（无课程）';
    const mark = isDone ? ' ✅' : '';
    const repeat = it.repeatCount > 1 ? `\n  ↻ 每周一次，共 ${it.repeatCount} 次（最后一次 ${it.lastWhen.getMonth() + 1}/${it.lastWhen.getDate()}）` : '';
    const longTag = (it.when - now) > 30 * 86400_000 ? ' · 长期' : '';
    let line = `[${n}] ${p2(it.when.getHours())}:${p2(it.when.getMinutes())} · ${course}${mark}${longTag}\n  ${it.emoji} ${it.title}${tag}${repeat}`;
    if (it.dueAt && Math.abs(it.dueAt - it.when) > 60_000) {
      line += `\n  ⏳ 真实截止 ${it.dueAt.getMonth() + 1}/${it.dueAt.getDate()} ${p2(it.dueAt.getHours())}:${p2(it.dueAt.getMinutes())}`;
    }
    if (it.link) line += `\n  🔗 ${it.link}`;
    blocks.push(line);
  }
  const fresh = items.filter((i) => newIds.has(i.id)).length;
  const tail = fresh ? `\n\n🆕 = 这次新出现的（${fresh} 条）` : '';
  let overdueBlock = '';
  if (overdue.length) {
    const lines = overdue.map((it) => {
      const days = Math.max(1, Math.round((now - it.when) / 86400000));
      const mark = doneIds.has(it.id) ? ' ✅' : '';
      return `[${it.n}] ${it.when.getMonth() + 1}/${it.when.getDate()} · ${it.course ?? ''}${mark}\n  ${it.emoji} ${it.title}（逾期 ${days} 天）`;
    });
    overdueBlock = `\n\n⚠️ 已过期未完成（可考虑补交）\n${lines.join('\n')}`;
  }
  return `${head}\n${blocks.join('\n')}${tail}${overdueBlock}`;
}

/** 终端/Telegram 用的等宽表格（CJK 按 2 宽计算） */
function padTo(str, width) {
  let w = 0;
  for (const ch of str) w += /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/.test(ch) ? 2 : 1;
  return str + ' '.repeat(Math.max(0, width - w));
}

function needsSubmit(it) {
  if (typeof it.needSubmit === 'boolean') return it.needSubmit;
  const hay = String((it.rawTitle ?? '') + ' ' + (it.title ?? ''));
  if (/需提交|提交|截止|submission|assignment|due/i.test(hay)) return true;
  if (/\bTest\b|\bQuiz\b|考试|测验|测评/i.test(hay)) return true;
  return ['作业', '测评', '考试', '演示', '小测'].includes(it.kindLabel);
}

export function buildDigestMarkdown(items, newIds, now, doneIds = new Set(), config = {}) {
  const semStart = new Date((config.semesterStart ?? '2026-10-05') + 'T00:00:00');
  const breaks = (config.breakWeeks ?? []).map((d) => new Date(d + 'T00:00:00').getTime());
  const WD = ['日', '一', '二', '三', '四', '五', '六'];
  const weekOf = (dt) => {
    const ws = new Date(dt); const wd = (ws.getDay() + 6) % 7;
    ws.setDate(ws.getDate() - wd); ws.setHours(0, 0, 0, 0);
    if (breaks.includes(ws.getTime())) return { key: 'break' + ws.getTime(), ws, isBreak: true };
    const passed = breaks.filter((b) => b < ws.getTime()).length;
    const n = Math.floor((ws - semStart) / (7 * 86400_000)) + 1 - passed;
    return { key: 'w' + ws.getTime(), ws, n, isBreak: false };
  };

  const groups = new Map();
  let idx = 0;
  for (const it of items) {
    // 归周规则：有截止按截止，否则按开放时间，再否则按计划时间
    const anchor = it.openAt ?? it.dueAt ?? it.when;
    const d = new Date(anchor);
    const w = weekOf(d);
    if (!groups.has(w.key)) groups.set(w.key, { ...w, rows: [] });
    const g = groups.get(w.key);
    const today = new Date(now); today.setHours(0, 0, 0, 0);
    const anchorForUrgent = it.dueAt ?? null;
    const urgent = anchorForUrgent ? ((new Date(anchorForUrgent).setHours(0, 0, 0, 0) - today.getTime()) / 86400_000) <= 1 : false;
    let title = applyGlossary(it.title);
    const codep = ((it.course ?? '').match(/[A-Z]{2,4}\d{4}/)?.[0]) ?? '';
    if (codep && title.startsWith(codep + ' ')) title = title.slice(codep.length + 1);
    const isDone = it.status === 'done' || doneIds.has(it.id);
    if (urgent && !isDone) title = '🔴 ' + title;
    const locked = !isDone && ((it.openAt && new Date(it.openAt) > now) || it.blockedBy);
    const overdueNow = !isDone && !locked && !!it.dueAt && needsSubmit(it) && new Date(it.dueAt) < now;
    g.rows.push({
      n: '—',
      status: isDone ? '✅' : (locked ? '🔒' : (overdueNow ? '⚠️' : '⬜')),
      isDone,
      when: it.dueAt
        ? `${p2(new Date(it.dueAt).getMonth() + 1)}/${p2(new Date(it.dueAt).getDate())} 周${WD[new Date(it.dueAt).getDay()]} ${p2(new Date(it.dueAt).getHours())}:${p2(new Date(it.dueAt).getMinutes())}`
        : (needsSubmit(it) ? '待确认' : '—'),
      code: codep || '—',
      prereqTitles: isDone ? [] : (it.prereq ?? []),
      depth: (it.prereq ?? []).length ? 1 : 0,
      keyTitle: title,
      rawWhen: new Date(anchor).toISOString(),
      open: it.openAt ? `${p2(new Date(it.openAt).getMonth() + 1)}/${p2(new Date(it.openAt).getDate())} ${p2(new Date(it.openAt).getHours())}:${p2(new Date(it.openAt).getMinutes())}` : '—',
      title,
    });
  }

  const sorted = [...groups.values()].sort((a, b) => a.ws - b.ws);

  // 先算依赖深度（前置越深越靠后），再编号，最后组内排序
  const allRows0 = sorted.flatMap((g) => g.rows);
  const byKey0 = new Map();
  for (const r of allRows0) { byKey0.set(r.keyTitle, r); byKey0.set(String(r.title).replace(/^🔴 /, ''), r); }
  const depthOf0 = (r, seen = new Set()) => {
    if (seen.has(r.keyTitle)) return 0;
    seen.add(r.keyTitle);
    let d = 0;
    for (const t of r.prereqTitles ?? []) { const dep = byKey0.get(t); if (dep) d = Math.max(d, depthOf0(dep, seen) + 1); }
    return d;
  };
  for (const r of allRows0) r.depth = depthOf0(r);
  for (const g of sorted) g.rows.sort((a, b) => Number(a.isDone) - Number(b.isDone) || (a.depth ?? 0) - (b.depth ?? 0) || new Date(a.rawWhen) - new Date(b.rawWhen));

  let seq = 0;
  for (const g of sorted) {
    for (const r of g.rows) { if (!r.isDone) { seq += 1; r.n = String(seq); } else r.n = '—'; }
  }
  const allRows = sorted.flatMap((g) => g.rows);
  const byKey = new Map();
  for (const r of allRows) { byKey.set(r.keyTitle, r); byKey.set(r.title.replace(/^🔴 /, ''), r); }
  const depthOf = (r, seen = new Set()) => {
    if (seen.has(r.keyTitle)) return r.depth ?? 0;
    seen.add(r.keyTitle);
    let d = 0;
    for (const t of r.prereqTitles ?? []) { const p = byKey.get(t); if (p) d = Math.max(d, depthOf(p, seen) + 1); }
    return d;
  };
  for (const r of allRows) r.depth = depthOf(r);
  const rank = new Map();
  for (const g of sorted) for (const r of g.rows) { rank.set(r.keyTitle, r.n); rank.set(r.title.replace(/^🔴 /, ''), r.n); }
  const out = [`### 📅 待办 · ${items.length} 条`, `生成时间：${new Date(now).toLocaleString('zh-CN',{hour12:false,month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'})}`];
  sorted.forEach((g, i) => {
    const a = g.ws; const b = new Date(g.ws); b.setDate(b.getDate() + 6);
    const range = `${a.getMonth() + 1}/${a.getDate()}–${b.getMonth() + 1}/${b.getDate()}`;
    if (i > 0) { out.push(''); out.push('---'); }
    out.push('');
    out.push(g.isBreak ? `#### 假期（${range}）` : `#### 第 ${g.n} 周（${range}）`);
    for (const r of g.rows) {
      const refs = (r.prereqTitles ?? []).map((t) => rank.get(t) ?? '?');
      r.pre = refs.length ? refs.join(',') : '';
    }
    const rows2 = [...g.rows].sort((a, b) => Number(a.isDone) - Number(b.isDone) || (a.depth ?? 0) - (b.depth ?? 0) || new Date(a.rawWhen) - new Date(b.rawWhen));
    out.push('| # | 状态 | 截止 | 开放 | 课程 | 事项 | 前置 |');
    out.push('|---|---|---|---|---|---|---|');
    for (const r of rows2) out.push(`| ${r.n} | ${r.status} | ${r.when} | ${r.open || '—'} | ${r.code} | ${r.title} | ${r.pre || '—'} |`);
  });
  return out.join('\n');
}

export function buildDigestTable(items, newIds, now, doneIds = new Set(), config = {}) {
  const semStart = new Date((config.semesterStart ?? '2026-10-05') + 'T00:00:00');
  const breaks = (config.breakWeeks ?? []).map((d) => new Date(d + 'T00:00:00').getTime());
  const weekLabel = (dt) => {
    const ws = new Date(dt); const wd = (ws.getDay() + 6) % 7;
    ws.setDate(ws.getDate() - wd); ws.setHours(0, 0, 0, 0);
    if (breaks.includes(ws.getTime())) return '假期';
    const passed = breaks.filter((b) => b < ws.getTime()).length;
    const n = Math.floor((ws - semStart) / (7 * 86400_000)) + 1 - passed;
    return n >= 1 ? `W${n}` : '—';
  };
  const rows = items.map((it) => {
    const d = new Date(it.when);
    const when = `${p2(d.getMonth() + 1)}/${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
    const code = /^[A-Z]{2,4}\d{4}$/.test(it.course ?? '') ? it.course : ((it.course ?? '').match(/[A-Z]{2,4}\d{4}/)?.[0] ?? '—');
    let title = applyGlossary(it.title);
    if (doneIds.has(it.id)) title += ' ✅';
    if (title.length > 24) title = title.slice(0, 23) + '…';
    return [weekLabel(d), when, code ?? '—', title];
  });
  const header = ['周次', '时间', '课程', '事项'];
  const all = [header, ...rows];
  const widths = header.map((_, i) => Math.max(...all.map((r) => displayWidth(r[i]))));
  const line = (l, m, r2, fill = '─') => l + widths.map((w) => fill.repeat(w + 2)).join(m) + r2;
  const fmt = (r) => '│' + r.map((c, i) => ' ' + padTo(c, widths[i]) + ' ').join('│') + '│';
  const out = [];
  out.push(`📅 待办 · ${items.length} 条`);
  const brkList = (config.breakWeeks ?? []).map((d) => {
    const a = new Date(d + 'T00:00:00'); const b = new Date(a); b.setDate(b.getDate() + 6);
    return `${a.getMonth() + 1}/${a.getDate()}–${b.getMonth() + 1}/${b.getDate()}`;
  });
  if (brkList.length) out.push(`假期：${brkList.join('、')}`);
  out.push('');
  out.push(line('┌', '┬', '┐'));
  out.push(fmt(header));
  out.push(line('├', '┼', '┤'));
  for (const r of rows) out.push(fmt(r));
  out.push(line('└', '┴', '┘'));
  return out.join('\n');
}

function displayWidth(str) {
  let w = 0;
  for (const ch of String(str)) w += /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/.test(ch) ? 2 : 1;
  return w;
}

export function buildRemind(it, now) {
  const t = it.start ?? it.when;
  const mins = Math.max(1, Math.round((t - now) / 60000));
  const lines = [
    `🔔 ${mins} 分钟后上课`,
    '',
    `${p2(t.getHours())}:${p2(t.getMinutes())} · ${it.course ?? '（无课程）'}`,
    `${it.emoji} ${it.title}`,
  ];
  if (it.link) lines.push(`🔗 ${it.link}`);
  return lines.join('\n');
}

/** 群名 → 中文课程名：靠课程编号对应 config.courses */
export function courseLabel(chatName, config) {
  const name = String(chatName ?? '');
  const courses = config.courses ?? {};
  const m = /\b([A-Z]{2,5}\d{3,4})\b/.exec(name);
  if (!m) return name;
  const code = m[1];
  const zh = courses[code];
  if (!zh) return name;
  const extra = name.replace(code, '').replace(/[()（）]/g, ' ').replace(/\s+/g, ' ').trim();
  const short = extra && extra.length <= 18 ? ` (${extra})` : '';
  return `${code} ${zh}${short}`;
}

/** 读取 WhatsApp 采集结果（上次推送之后的）：优先 SQLite，退回 NDJSON */
export async function recentWaMessages(config, sinceTs) {
  const dir = config.storage?.dir || here;
  const allow = new Set(config.waIngest?.groups ?? []);
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(join(dir, 'wa.db'), { readOnly: true });
    const rows = db.prepare(
      'SELECT id, chat, sender, sent_at, received_at, kind, text FROM messages WHERE received_at > ? ORDER BY received_at ASC',
    ).all(sinceTs);
    db.close();
    return rows
      .map((r) => ({
        id: r.id, chatName: r.chat, senderName: r.sender, ts: r.sent_at,
        receivedAt: r.received_at, kind: r.kind, text: r.text,
      }))
      .filter((m) => !allow.size || allow.has(m.chatName));
  } catch {
    // 退回旧路径
  }
  const file = join(here, 'wa-messages.ndjson');
  let raw = '';
  try { raw = await readFile(file, 'utf8'); } catch { return []; }
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const m = JSON.parse(line);
      if (!allow.size || allow.has(m.chatName)) {
        if ((m.receivedAt ?? 0) > sinceTs) out.push(m);
      }
    } catch {}
  }
  return out;
}

function keyFromFile(keyFile, keyName) {
  try {
    const YAML = require('yaml');
    const doc = YAML.parse(readFileSyncSafe(keyFile));
    return doc?.refs?.[keyName] ?? null;
  } catch { return null; }
}

/** 同步读 YAML：避免额外依赖，只解析 refs: 段 */
function readFileSyncSafe(path) {
  return require('node:fs').readFileSync(path, 'utf8');
}

/** 一次模型调用：把群预览压成要点（失败就退回原文列表） */
export async function summarizeGroupMessages(messages, config, log = console.log) {
  if (!messages.length) return '';
  const llm = config.llm ?? {};
  // 每个群保留最近几条（按时间），群名换成中文课程名
  const byChat = new Map();
  for (const m of messages) {
    const label = courseLabel(m.chatName, config);
    const arr = byChat.get(label) ?? [];
    arr.push(m);
    byChat.set(label, arr);
  }
  const lines = [...byChat.entries()]
    .map(([name, arr]) => {
      const last = arr.slice(-10).map((m) => m.text).join(' / ');
      return `[${name}] ${last}`.slice(0, 2500);
    })
    .join('\n');

  const fallback = () => [...byChat.entries()]
    .map(([name, arr]) => `• ${name}：${arr.at(-1).text.slice(0, 120)}`)
    .join('\n');

  const text = await callLLM(config, [
    '你是学生的助理。下面是课程 WhatsApp 群里的消息（可能有遗漏）。',
    '请提取所有「需要行动或留意」的事项：作业、考试、quiz、截止时间、提交方式、上课时间/地点变更、需要回复/报名/填表/带东西的事。',
    '输出规则：',
    '1) 每条一行，格式「• 【群名】事项（若有日期或时间就写上）」；',
    '2) 按群归类，同群多条可并列；最多 10 条；',
    '3) 忽略寒暄、贴图、表情、表情包、闲聊、"在吗"、接龙报名里的重复名字；',
    '4) 完全没有可行动信息就只输出「无」。',
  ].join('\n'), lines, { maxTokens: llm.maxTokens ?? 400, thinking: 'disabled', log });
  if (!text) { log('[llm] summarize 全部 provider 失败，回退'); return fallback(); }
  return text;
}

/** 标题归一化，用于把 PB 的"已提交"和日历事件对上 */
export function normTitle(s) {
  return String(s ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 读取扩展采集的 PB 提交状态（标题集合） */
export async function loadSubmitted(config) {
  const dir = config.storage?.dir || here;
  try {
    const raw = await readFile(join(dir, 'pb-status.json'), 'utf8');
    const doc = JSON.parse(raw);
    const set = new Set();
    for (const item of doc.submitted ?? []) set.add(normTitle(item.title));
    return set;
  } catch { return new Set(); }
}

/** 判断某条日历事件是否已提交：精确匹配 + 互相包含（标题长度足够时） */
export function isSubmitted(title, submittedSet) {
  const t = normTitle(title);
  if (!t) return false;
  if (submittedSet.has(t)) return true;
  if (t.length < 12) return false;
  for (const s of submittedSet) {
    if (s.length < 12) continue;
    if (t.includes(s) || s.includes(t)) return true;
  }
  return false;
}

/** 余额：只查 DeepSeek 官方口径（juflow 没有余额接口，只有用量） */
export async function fetchBalances(config) {
  const list = config.balances ?? [];
  const results = await Promise.all(list.map(async (b) => {
    try {
      const key = readKey(b.keyFile, b.keyName);
      if (!key) return null;
      const res = await fetch(`${b.baseURL ?? 'https://api.deepseek.com'}/user/balance`, {
        headers: { authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return null;
      const j = await res.json();
      const cny = (j.balance_infos ?? []).find((x) => x.currency === 'CNY');
      return cny ? `${b.label} ¥${Number(cny.total_balance).toFixed(2)}` : null;
    } catch { return null; }
  }));
  return results.filter(Boolean).join(' · ');
}

/**
 * 从本地用量账本读「今日 / 本月」花费，和余额一起显示在推送底部。
 *
 * ⚠️ 账本里 ginka / free 这两个 provider 的 cost 恒为 0（dsh 的计价表没有它们），
 *    所以 ginka 的真实消耗必须由调用方从它自己的计费接口取，再通过 extra 传进来，
 *    否则「今日/本月」只会算到 deepseek-official。
 */
function readSpendSummary(config, extra = {}) {
  try {
    const ledger = JSON.parse(readFileSync(process.env.DSH_USAGE_LEDGER ?? join(here, 'usage-ledger.json'), 'utf8'));
    const days = ledger.days ?? {};
    const pad = (n) => String(n).padStart(2, '0');
    const d = new Date();
    const todayKey = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const monthKey = todayKey.slice(0, 7);
    const sum = (k) => {
      let c = 0;
      for (const prov of Object.values(days[k] ?? {})) for (const m of Object.values(prov)) c += Number(m.cost ?? 0);
      return c;
    };
    const today = sum(todayKey) + Number(extra.today ?? 0);
    let month = 0;
    for (const k of Object.keys(days)) if (k.startsWith(monthKey)) month += sum(k);
    month += Number(extra.month ?? 0);
    const budget = config.spendBudget ?? {};
    const parts = [`今日 ¥${today.toFixed(2)}`, `本月 ¥${month.toFixed(0)}`];
    if (budget.monthly) parts[1] += `/${budget.monthly}`;
    let warn = '';
    if (budget.daily && today > Number(budget.daily)) warn = '⚠️超日额 ';
    if (budget.monthly && month > Number(budget.monthly)) warn = '⚠️超月预算 ';
    return `${warn}${parts.join(' · ')}`;
  } catch { return null; }
}

/** 推送底部那行：余额 + 今日/本月花费，余额过低时加告警 */
export async function walletLine(config) {
  const bal = await fetchBalances(config);

  // juflow 余额：优先用 Chrome 扩展抓到的页面精确值（6 小时内），否则退回锚点估算
  let jf = '';
  try {
    const raw = JSON.parse(readFileSync(process.env.JUFLOW_PAGE ?? join(here, 'juflow-page.json'), 'utf8'));
    const bal = Number(raw?.payload?.balance ?? raw?.balance);
    const at = Date.parse(raw?.payload?.at ?? raw?.at ?? '');
    if (Number.isFinite(bal) && Date.now() - at < 6 * 3600_000) {
      jf = `juflow ¥${bal.toFixed(2)}`;
      if (bal < 3) jf = '⚠️' + jf;
    }
  } catch {}
  if (!jf) try {
    const { spawnSync } = await import('node:child_process');
    const r = spawnSync(process.execPath, [join(here, 'juflow-balance.mjs'), '--json'], { encoding: 'utf8', timeout: 12000 });
    const j = JSON.parse(String(r.stdout || '{}'));
    if (Number.isFinite(j.remaining)) {
      jf = `juflow≈¥${Number(j.remaining).toFixed(2)}`;
      if (Number(j.remaining) < 3) jf = '⚠️' + jf;
    }
  } catch {}

  // ginka 用量（有 sk- key 就能读计费接口）
  // 顺带把它的今日/本月消耗取出来，补进下面的 spend —— 账本里 ginka 的 cost 恒为 0
  let gk = '';
  let gkToday = 0;
  let gkMonth = 0;
  let gkPool = null;
  try {
    const { spawnSync } = await import('node:child_process');
    const r = spawnSync(process.execPath, [join(here, 'ginka-balance.mjs'), '--json'], { encoding: 'utf8', timeout: 12000 });
    const j = JSON.parse(String(r.stdout || '{}'));
    if (j.ok && Number.isFinite(j.today)) gkToday = Number(j.today);
    if (j.ok && Number.isFinite(j.month)) gkMonth = Number(j.month);
    if (j.ok && j.pool) gkPool = j.pool;
    if (j.ok && Number.isFinite(j.balance)) {
      const pool = '';
      gk = `ginka ¥${Number(j.balance).toFixed(2)}${pool}`;
    }
    else if (j.ok && Number.isFinite(j.used)) gk = `ginka已用 ¥${Number(j.used).toFixed(2)}`;
  } catch {}

  const spend = readSpendSummary(config, { today: gkToday, month: gkMonth });

  // ginka 免费池：优先本地小服务（读浏览器页面上那句'剩余 X亿'），
  // 拿不到就退回 ginka-balance 的探测结果（那里能区分"未到开放时段"）
  let gf = '';
  try {
    const r = await fetch('http://127.0.0.1:8799/ginka-free', { signal: AbortSignal.timeout(8000) });
    const j = await r.json();
    if (j.ok && Number.isFinite(j.remaining)) gf = `免费 ${j.remaining}亿`;
  } catch {}
  if (!gf && gkPool) {
    if (gkPool.status === 'open' && Number.isFinite(gkPool.percent)) gf = `免费池已用 ${gkPool.percent}%`;
    else if (gkPool.status === 'closed') gf = `免费池未开放(${gkPool.window || '10-12,14-23'})`;
  }

  const parts = [bal, gk, gf, jf, spend].filter(Boolean);
  if (!parts.length) return '';
  const lowAt = Number(config?.spendBudget?.lowBalance ?? 3);
  const nums = [...String(bal ?? '').matchAll(/¥([\d.]+)/g)].map((m) => Number(m[1]));
  const low = nums.length && nums.some((n) => n < lowAt);
  return `${low ? `⚠️余额低于 ¥${lowAt} ` : ''}${parts.join(' · ')}`;
}

function readKey(path, name) {
  try {
    const re = new RegExp(`^\\s*${name}\\s*:\\s*(\\S+)\\s*$`, 'm');
    return re.exec(readFileSync(path, 'utf8'))?.[1] ?? null;
  } catch { return null; }
}

/** 通用一次 LLM 调用（失败返回 null） */
/** 按 config.llm.chain 依次尝试（默认只用一个）；每个都失败才返回 null */
function llmChain(config, now = new Date(), purpose = 'default') {
  const llm = config.llm ?? {};
  // 按用途选链路：batch=批量（免费优先），quality=要一致（付费优先），default=原顺序
  const pick =
    purpose === 'batch' && Array.isArray(llm.chainBatch) && llm.chainBatch.length ? llm.chainBatch
    : purpose === 'quality' && Array.isArray(llm.chainQuality) && llm.chainQuality.length ? llm.chainQuality
    : Array.isArray(llm.chain) && llm.chain.length ? llm.chain
    : [llm];
  const list = [...pick];
  // 白天（08–22）juflow 是峰时价、比官方贵 ⇒ 官方在前；夜里反过来
  const hour = now.getHours();
  const day = hour >= 8 && hour < 22;
  const rank = (x) => {
    const pref = x.prefer ?? '';
    if (pref === 'always') return -1;
    if (day) return pref === 'day' ? 0 : pref === 'night' ? 1 : 0;
    return pref === 'night' ? 0 : pref === 'day' ? 1 : 0;
  };
  list.sort((a, b) => rank(a) - rank(b));
  return list.map((p) => ({
    baseURL: p.baseURL ?? llm.baseURL ?? 'https://api.deepseek.com',
    keyFile: p.keyFile ?? llm.keyFile,
    keyName: p.keyName ?? llm.keyName,
    model: p.model ?? llm.model ?? 'deepseek-flash',
    timeoutMs: Number(p.timeoutMs ?? llm.timeoutMs ?? 25000),
    label: p.label ?? (p.baseURL ? String(p.baseURL).replace(/^https?:\/\//, '') : 'llm'),
  }));
}

// 图片 → data URL（OpenAI 兼容的多模态输入格式）
async function imageDataUrl(file) {
  const buf = await readFile(file);
  const ext = String(file).toLowerCase().endsWith('.png') ? 'png' : 'jpeg';
  return `data:image/${ext};base64,${buf.toString('base64')}`;
}

export async function callLLMWithImage(config, system, user, imageFile, opts = {}) {
  return callLLM(config, system, user, { ...opts, imageFile });
}

export async function callLLM(config, system, user, { maxTokens = 800, log = console.log, thinking = null, temperature = 0.3, imageFile = null } = {}) {
  if (process.env.DUMP_LLM) console.error("[DUMP]\n==SYSTEM==\n" + system + "\n==USER==\n" + user + "\n==END==");
  for (const prov of llmChain(config)) {
    const text = await callLLMOnce(prov, system, user, { maxTokens, log, thinking, temperature, imageFile });
    if (text) return text;
  }
  return null;
}

async function callLLMOnce(prov, system, user, { maxTokens, log, thinking, temperature = 0.3, imageFile = null }) {
  const key = readKey(prov.keyFile, prov.keyName);
  if (!key) { log(`[llm] ${prov.label}: no key`); return null; }

  // 推理型模型会先把预算花在思考上，content 为空不等于失败
  // → 空一次就把预算翻 4 倍再来，最多 3 次（价格便宜，宁可多给）
  let budget = maxTokens;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(`${prov.baseURL}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model: prov.model,
          temperature,
          max_tokens: budget,
          // 这条通道有 bug：system + 多模态 content 一起发，图片会被丢掉
          // → 有图时把 system 并进 user，用一条消息
          messages: imageFile ? [{ role: 'user', content: [
            { type: 'image_url', image_url: { url: await imageDataUrl(imageFile) } },
            { type: 'text', text: system + '\n\n' + user },
          ] }] : [{ role: 'system', content: system }, { role: 'user', content: user }],
          ...(thinking ? { thinking: { type: thinking } } : {}),
        }),
        signal: AbortSignal.timeout(prov.timeoutMs),
      });
      const body = await res.json();
      const text = body?.choices?.[0]?.message?.content?.trim();
      if (text) return text;

      const reason = body?.usage?.completion_tokens_details?.reasoning_tokens || 0;
      budget *= 4;
      if (attempt < 2) { log(`[llm] ${prov.label} 空内容（reasoning ${reason}）→ 加到 ${budget} 再试`); continue; }
      log('[llm] body ' + JSON.stringify(body).slice(0, 300));
      return null;
    } catch (e) {
      log(`[llm] ${prov.label} failed: ${e.name === 'TimeoutError' ? 'timeout' : e.message}`);
      return null;
    }
  }
  return null;
}

export async function sendRichMessage(token, chatId, markdown) {
  const res = await fetch(`https://api.telegram.org/bot${token}/sendRichMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, rich_message: { markdown } }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.ok === false) throw new Error(`Rich 发送失败：${JSON.stringify(body).slice(0, 200)}`);
}

export async function sendTelegram(token, chatId, text, opts = {}) {
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true, ...(opts.parseMode ? { parse_mode: opts.parseMode } : {}) }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.ok === false) throw new Error(`Telegram 发送失败：${JSON.stringify(body).slice(0, 200)}`);
}

/**
 * @param {object} opts
 * @param {boolean} [opts.remind] 上课前提醒模式
 * @param {boolean} [opts.dry]    只打印不发送
 * @param {number}  [opts.days]   待办窗口天数
 * @param {boolean} [opts.force]  忽略 20 分钟去重
 */
export async function runDigest(opts = {}) {
  const { remind = false, dry = false, force = false, log = console.log } = opts;
  const config = await loadConfig();
  const windowDays = opts.days ?? config.days ?? 7;
  const now = new Date();
  const state = await loadState(config);
  const ledger = await loadPlanLedger();
  let items;
  let doneItems = [];
  if (ledger?.items?.length) {
    const mapIt = (x) => ({
      id: x.fp ?? x.id ?? x.title,
      title: x.title,
      rawTitle: x.rawTitle ?? x.title,
      emoji: x.emoji ?? '📌',
      kindLabel: x.kindLabel ?? '手动',
      when: new Date(x.plannedAt),
      dueAt: x.dueAt ? new Date(x.dueAt) : null,
      openAt: x.openAt ? new Date(x.openAt) : null,
      noStartTime: x.noStartTime === true,
      prereq: x.prereq ?? [],
      blockedBy: x.blockedBy ?? false,
      needSubmit: x.needSubmit,
      course: x.course ?? null,
      link: x.link ?? null,
      repeatCount: x.repeatCount ?? 1,
      lastWhen: x.lastWhen ? new Date(x.lastWhen) : null,
      source: x.source,
      status: x.status ?? 'todo',
    });
    const alive = ledger.items.filter((x) => !x.stale);
    items = alive.filter((x) => x.status !== 'done').map(mapIt);
    doneItems = alive.filter((x) => x.status === 'done').map(mapIt);
  } else {
    items = buildItems(parseEvents(await fetchIcs(config.icsUrl)), config);
  }


  if (remind) {
    const from = new Date(now.getTime() - 60 * 1000);
    const to = new Date(now.getTime() + 45 * 60 * 1000);
    // 只有"上课类"事件才发上课提醒（作业/预习/手动待办一律不冒充上课）
    const isClassItem = (it) => {
      const hay = `${it.rawTitle ?? ''} ${it.title ?? ''}`;
      // 讲义/视频/幻灯片/录音不是“课”，别在半夜提醒
      if (/notes?\b|video|slide|material|recording|reading|讲义|视频|幻灯片/i.test(hay)) return false;
      if (/出勤|考勤|上课|讲座|檄讲|attendance|lab\b|seminar|tutorial|lecture/i.test(hay)) return true;
      return ['上课', '讲座'].includes(it.kindLabel);
    };
    const due = items.filter((it) => {
      const t = it.start ?? it.when;
      if (it.noStartTime) return false;   // 没有真实开放时间 → 不是“马上要上课”
      if (!isClassItem(it)) return false;
      return t >= from && t <= to && state.reminded?.[`${it.id}|${dayKey(t)}`] !== true;
    });
    if (!due.length) { log('[remind] nothing due'); return 0; }
    for (const it of due) {
      const msg = buildRemind(it, now);
      log(msg);
      if (!dry) await sendTelegram(config.telegram.token, config.telegram.chatId, msg);
      state.reminded = state.reminded ?? {};
      state.reminded[`${it.id}|${dayKey(it.start ?? it.when)}`] = true;
    }
    if (!dry) await saveState(config, state);
    log('[remind done]');
    return due.length;
  }

  const horizon = new Date(now.getTime() + windowDays * 86400000);
  const done = new Set(state.doneIds ?? []);
  // 自动识别"已提交"（来自 PB 扩展采集的状态）
  const submitted = await loadSubmitted(config);
  const upcoming = items
    .filter((it) => (it.when >= now && it.when <= horizon) || (it.when < now && it.when >= new Date(now.getTime() - 7 * 86400_000)))
    .map((it) => (isSubmitted(it.rawTitle || it.title, submitted) ? { ...it, autoDone: true } : it));
  for (const it of upcoming) if (it.autoDone) done.add(it.id);

  // 已过期未完成：从"历史上见过的事件"里找（日历本身可能不再返回过去的事件）
  const overdueDays = config.overdueDays ?? 14;
  const overdueKinds = new Set(['作业', '测评', '考试', '演示', '小测', '补课']);
  state.knownEvents = state.knownEvents ?? {};
  for (const it of items) {
    state.knownEvents[it.id] = {
      id: it.id, title: it.title, rawTitle: it.rawTitle, course: it.course,
      emoji: it.emoji, kindLabel: it.kindLabel, when: it.when.toISOString(), link: it.link ?? null,
    };
  }
  // 清理太老的记录
  for (const [id, ev] of Object.entries(state.knownEvents)) {
    if (Date.parse(ev.when) < now - 60 * 86400000) delete state.knownEvents[id];
  }
  const overdue = Object.values(state.knownEvents)
    .map((ev) => ({ ...ev, when: new Date(ev.when) }))
    .filter((it) => it.when < now && (now - it.when) <= overdueDays * 86400000)
    .filter((it) => overdueKinds.has(it.kindLabel))
    .filter((it) => !done.has(it.id))
    .filter((it) => !isSubmitted(it.rawTitle || it.title, submitted))
    .sort((a, b) => a.when - b.when)
    .slice(-5);

  const newIds = new Set(upcoming.filter((i) => !state.seen[i.id]).map((i) => i.id));
  // 给过期项接着编号，方便「完成 N」
  overdue.forEach((it, i) => { it.n = upcoming.length + i + 1; });
  const useTable = (config.telegram?.layout ?? 'table') === 'table';
  const doneInWindow = (doneItems ?? []).filter((it) => {
    const t = it.when;
    return t >= new Date(now.getFullYear(), now.getMonth(), now.getDate() - 14) && t <= new Date(now.getTime() + windowDays * 86400_000);
  }).map((it) => ({ ...it, status: 'done' }));
  const displayItems = [...upcoming, ...doneInWindow].sort((a, b) => a.when - b.when);
  let text = useTable
    ? buildDigestMarkdown(displayItems, newIds, now, done, config)
    : buildDigest(upcoming, newIds, now, windowDays, done, overdue, config);
  state.lastList = [
    ...upcoming.map((it, i) => ({ n: i + 1, id: it.id, title: it.title, when: it.when.toISOString() })),
    ...overdue.map((it) => ({ n: it.n, id: it.id, title: it.title, when: it.when.toISOString(), overdue: true })),
  ];

  // 群消息摘要：只取上次推送之后的预览，一次模型调用
  const since = Number(state.lastSent ?? 0) || (Date.now() - 24 * 3600 * 1000);
  const wa = await recentWaMessages(config, since);
  if (wa.length) {
    const summary = await summarizeGroupMessages(wa, config, log);
    if (summary) {
      text += `\n\n💬 群消息（${new Set(wa.map((m) => m.chatName)).size} 个群有新动静）\n${summary}`;
      text += '\n\n（想追问某个群：直接回「CSS3100 群里说了什么」）';
    }
  }
  const wallet = await walletLine(config);
  if (wallet) text += `\n\n💰 ${wallet}`;
  if (upcoming.length) text += '\n\n（已交/不用看：回「完成 2」或「完成 实验课」）';
  log(text);

  if (dry || !config.telegram?.token || !config.telegram?.chatId) { log('[dry] 未发送'); return 0; }
  const last = Number(state.lastSent ?? 0);
  if (Date.now() - last < 20 * 60 * 1000 && !force) {
    log('[skip] 20 分钟内刚推过');
    return 0;
  }
  if (useTable) {
    await sendRichMessage(config.telegram.token, config.telegram.chatId, text);
  } else {
    await sendTelegram(config.telegram.token, config.telegram.chatId, text);
  }
  for (const it of upcoming) state.seen[it.id] = true;
  state.lastSent = Date.now();
  await saveState(config, state);
  log('[sent]');
  return upcoming.length;
}
