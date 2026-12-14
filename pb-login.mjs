#!/usr/bin/env node
/**
 * PutraBLAST 自动登录 + 拉取作业提交状态（服务端，不开浏览器）
 * - 凭据：set-pb-credentials.cmd 用 DPAPI 加密存的 pb-credential.xml
 * - 流程：CAS/UPM-ID 表单登录 → 拿 MoodleSession → 逐门课读作业状态 → 写 pb-status.json
 * - 失败不抛错，只记录，避免影响推送
 *
 *   node pb-login.mjs            # 登录并刷新状态
 *   node pb-login.mjs --debug    # 额外打印诊断
 */
import { execFileSync } from 'node:child_process';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { here } from './core.mjs';

const SSO = 'https://upm-id-hdc.upm.edu.my/sso/login';
const SERVICE = 'https://putrablastdk.upm.edu.my/login/index.php';
const BASE = 'https://putrablastdk.upm.edu.my';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36';

export function jar() {
  const map = new Map();
  return {
    header: () => [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; '),
    absorb(res) {
      for (const c of res.headers.getSetCookie?.() ?? []) {
        const [pair] = c.split(';');
        const i = pair.indexOf('=');
        if (i > 0) map.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
      }
    },
    dump: () => Object.fromEntries(map),
    load(obj) { for (const [k, v] of Object.entries(obj ?? {})) map.set(k, v); },
  };
}

function readCredential(debug) {
  try {
    const ps = [
      `$c = Import-Clixml -Path '${join(here, 'pb-credential.xml')}'`,
      `$n = $c.GetNetworkCredential()`,
      `$b = [Text.Encoding]::UTF8.GetBytes($n.UserName + "\`n" + $n.Password)`,
      `[Convert]::ToBase64String($b)`,
    ].join('; ');
    const b64 = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', ps], { encoding: 'utf8', windowsHide: true }).trim();
    const decoded = Buffer.from(b64, 'base64').toString('utf8');
    const idx = decoded.indexOf('\n');
    const username = decoded.slice(0, idx).trim();
    const password = decoded.slice(idx + 1);
    if (!username || !password) throw new Error('empty credential');
    return { username, password };
  } catch (e) {
    if (debug) console.log('credential read failed:', e.message);
    return null;
  }
}

async function fetchFollow(url, opts, cookies, maxHops = 15) {
  let current = url;
  for (let i = 0; i < maxHops; i += 1) {
    const res = await fetch(current, {
      ...opts,
      redirect: 'manual',
      headers: { 'user-agent': UA, cookie: cookies.header(), ...(opts?.headers ?? {}) },
    });
    cookies.absorb(res);
    const loc = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && loc) {
      current = new URL(loc, current).href;
      continue;
    }
    return { res, url: current };
  }
  throw new Error('redirect loop');
}

function hiddenInputs(html) {
  const out = {};
  for (const m of html.matchAll(/<input[^>]*type="hidden"[^>]*>/gi)) {
    const tag = m[0];
    const name = /\bname="([^"]+)"/i.exec(tag)?.[1];
    const value = /\bvalue="([^"]*)"/i.exec(tag)?.[1] ?? '';
    if (name) out[name] = value;
  }
  return out;
}

/** 找到包含 username 的那个表单，返回 { action, fields } */
function loginForm(html) {
  const forms = [...html.matchAll(/<form[^>]*>[\s\S]*?<\/form>/gi)].map((m) => m[0]);
  const form = forms.find((f) => /name="username"/i.test(f));
  if (!form) return null;
  const action = /action="([^"]*)"/i.exec(form)?.[1] ?? '';
  const fields = {};
  for (const m of form.matchAll(/<input[^>]*>/gi)) {
    const tag = m[0];
    const name = /\bname="([^"]+)"/i.exec(tag)?.[1];
    const value = /\bvalue="([^"]*)"/i.exec(tag)?.[1] ?? '';
    if (name) fields[name] = value;
  }
  return { action, fields };
}

export async function login(debug) {
  const cred = readCredential(debug);
  if (!cred) return { ok: false, reason: 'no-credential' };

  const cookies = jar();
  const loginUrl = `${SSO}?service=${encodeURIComponent(SERVICE)}`;
  const { res: pageRes, url: pageUrl } = await fetchFollow(loginUrl, {}, cookies);
  const html = await pageRes.text();
  if (debug) console.log('login page:', pageUrl, 'len', html.length, 'captcha', /captcha/i.test(html));

  const form = loginForm(html);
  if (!form) return { ok: false, reason: 'no-login-form' };
  if (debug) console.log('form action:', form.action, 'fields:', Object.keys(form.fields).join(','));

  const action = new URL(form.action || pageUrl, pageUrl).href;
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(form.fields)) body.set(k, v);
  body.set('username', cred.username);
  body.set('password', cred.password);
  if (!body.has('_eventId')) body.set('_eventId', 'submit');

  const { res: postRes, url: postUrl } = await fetchFollow(action, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      referer: pageUrl,
      origin: new URL(pageUrl).origin,
    },
    body: body.toString(),
  }, cookies);
  if (debug) {
    const snippet = (await postRes.clone().text()).replace(/\s+/g, ' ').slice(0, 300);
    console.log('after POST:', postUrl, postRes.status, 'cookies', Object.keys(cookies.dump()).join(','));
    if (postRes.status >= 400) console.log('body:', snippet);
  }

  // 423 = 账号被 CAS 临时锁定，别再试，进入冷却
  if (postRes.status === 423) {
    await writeFile(join(here, 'pb-lock.json'), JSON.stringify({ until: Date.now() + 60 * 60_000, at: Date.now(), reason: 'locked' }), 'utf8');
    return { ok: false, reason: 'locked' };
  }

  const jarNow = cookies.dump();
  if (!jarNow.MoodleSession) return { ok: false, reason: 'no-moodle-session', finalUrl: postUrl };

  // 更新会话 cookie 缓存
  await writeFile(join(here, 'pb-cookies.json'), JSON.stringify(jarNow, null, 2), 'utf8');
  return { ok: true, cookies: jarNow, finalUrl: postUrl };
}

/** 解析作业页面：找出「已提交」的行 */
function parseAssignIndex(html) {
  const submitted = [];
  const pending = [];
  for (const row of html.split(/<tr[\s>]/i).slice(1)) {
    if (!/\/mod\/assign\/view\.php\?id=\d+/i.test(row)) continue;
    const title = (/<a[^>]*href="[^"]*\/mod\/assign\/view\.php\?id=\d+"[^>]*>([\s\S]*?)<\/a>/i.exec(row)?.[1] ?? '')
      .replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    if (!title) continue;
    const text = row.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    if (/已提交|\bsubmitted\b/i.test(text) && !/未提交|not submitted/i.test(text)) submitted.push({ title });
    else if (/未提交|not submitted|需提交/i.test(text)) pending.push({ title });
  }
  return { submitted, pending };
}

export async function refreshPbStatus(config, { debug = false } = {}) {
  const dir = config.storage?.dir || here;
  await mkdir(dir, { recursive: true });

  // 冷却检查：被锁过就别再撞
  try {
    const lock = JSON.parse(await readFile(join(here, 'pb-lock.json'), 'utf8'));
    if (Date.now() < Number(lock.until ?? 0)) return { ok: false, reason: 'cooldown' };
  } catch {}

  const loginResult = await login(debug);
  if (!loginResult.ok) return loginResult;

  const cookies = jar();
  cookies.load(loginResult.cookies);

  const courses = Object.keys(config.courses ?? {});
  const courseIds = config.pbCourseIds ?? {};
  const submitted = [];
  const pending = [];

  for (const code of courses) {
    const id = courseIds[code];
    if (!id) continue;
    try {
      const { res } = await fetchFollow(`${BASE}/mod/assign/index.php?id=${id}`, {}, cookies);
      const html = await res.text();
      const parsed = parseAssignIndex(html);
      for (const x of parsed.submitted) submitted.push({ ...x, course: code });
      for (const x of parsed.pending) pending.push({ ...x, course: code });
      if (debug) console.log('course', code, 'submitted', parsed.submitted.length, 'pending', parsed.pending.length);
    } catch (e) {
      if (debug) console.log('course', code, 'failed', e.message);
    }
  }

  const doc = {
    at: new Date().toISOString(),
    checkedAt: Date.now(),
    submitted: submitted.map((x) => ({ title: x.title, url: '' })),
    pending: pending.map((x) => ({ title: x.title })),
  };
  await writeFile(join(dir, 'pb-status.json'), JSON.stringify(doc, null, 2), 'utf8');
  return { ok: true, submitted: submitted.length, pending: pending.length };
}

if (process.argv[1] && process.argv[1].endsWith('pb-login.mjs')) {
  const { loadConfig } = await import('./core.mjs');
  const config = await loadConfig();
  const r = await refreshPbStatus(config, { debug: process.argv.includes('--debug') });
  console.log(JSON.stringify(r));
}


/** 复用内部 fetchFollow：登录后抓任意页面（返回最终 HTML） */
export async function pbSession(config, urls = []) {
  const r = await login(false);
  if (!r.ok) return { ok: false, reason: r.reason };
  const cookies = jar();
  cookies.load(r.cookies);
  const pages = [];
  for (const u of urls) {
    const { res, url } = await fetchFollow(u, {}, cookies);
    pages.push({ url, status: res.status, text: await res.text() });
  }
  return { ok: true, pages, cookies: cookies.dump() };
}
