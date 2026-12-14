#!/usr/bin/env node
/**
 * PutraBLAST 待办 CLI（薄壳，逻辑在 core.mjs）
 *   node pb-digest.mjs                # 未来 N 天待办 → 发 Telegram
 *   node pb-digest.mjs --dry          # 只打印
 *   node pb-digest.mjs --days 14      # 临时改窗口
 *   node pb-digest.mjs --remind       # 上课前提醒模式
 *   node pb-digest.mjs --force        # 忽略 20 分钟去重
 */
import { runDigest } from './core.mjs';

const args = process.argv.slice(2);
const daysAt = args.indexOf('--days');
try {
  await runDigest({
    remind: args.includes('--remind'),
    dry: args.includes('--dry'),
    force: args.includes('--force'),
    days: daysAt >= 0 ? Number(args[daysAt + 1]) : undefined,
  });
} catch (e) {
  if (e?.friendly) { console.error(e.message); process.exit(1); }
  throw e;
}
