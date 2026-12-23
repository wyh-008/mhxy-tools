/**
 * 账号保护层（Account Guard）—— 防止把藏宝阁账号打到风控/冻结
 *
 * 背景：2026-11-23 曾用并发 20~36 做吞吐压测，直接把账号打成
 *   "账号数据异常，已保护性冻结至次日"（status=0）。
 * 结论：藏宝阁的限流是**账号级**的，客户端并发再高也没有收益，只会得罪风控。
 *
 * 本模块把所有出网请求收敛成一条受控通道，四道闸门：
 *   1) 保守限速（令牌桶）      —— 默认 1.2 请求/秒，硬上限 2.0，任何调用方都改不上去
 *   2) 硬并发上限              —— 最多 4 个在途请求（与限速共同作用）
 *   3) 请求预算                —— 单次扫描最多 N 次请求，用完即停，绝不无限扫
 *   4) 熔断 + 冷却期持久化      —— 一旦出现风控信号立即全停，冷却期写盘，
 *                                 重启程序也不会立刻再打（这是上次二次被冻的直接原因）
 *
 * 另外带"自适应降速"：连续成功且响应快才缓慢提速（上限 2.0/s）；
 * 一旦超时/连续失败就立刻降速，把速度让给账号安全。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '..', 'data');
const STATE_FILE = path.join(DATA_DIR, 'guard.json');

/* ---------------- 安全边界（不可被调用方突破） ---------------- */
export const SAFE = {
  defaultRate: 1.2,      // 默认请求/秒
  minRate: 0.5,
  maxRate: 2.0,          // 硬上限
  maxConcurrency: 4,     // 硬并发上限
  defaultBudget: 400,    // 单次扫描默认请求预算
  minBudget: 10,
  maxBudget: 4000,       // 提高上限：整服「预热缓存」要翻上百页列表 + 上千个详情
  cooldownFreeze: 12 * 3600 * 1000,   // 冻结 → 冷却 12 小时
  cooldownCaptcha: 30 * 60 * 1000,    // 验证码 → 冷却 30 分钟
  cooldownOther: 10 * 60 * 1000,      // 其它异常 → 冷却 10 分钟
};

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, Number(v)));

const st = {
  rate: SAFE.defaultRate,
  tokens: SAFE.defaultRate,
  lastRefill: Date.now(),
  inFlight: 0,
  okStreak: 0,
  failStreak: 0,
  recentMs: [],              // 最近若干次响应耗时，用于自适应提速判断
  budget: { limit: SAFE.defaultBudget, used: 0, enabled: false },
  trip: null,                // { at, until, msg, code }
  totalOk: 0,
  totalFail: 0,
  downgrades: 0,
};

/* ---------------- 冷却期持久化 ---------------- */
function loadState() {
  try {
    if (!fs.existsSync(STATE_FILE)) return;
    const j = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (j.trip && j.trip.until > Date.now()) st.trip = j.trip;
  } catch { /* 忽略损坏文件 */ }
}
function saveState() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify({ trip: st.trip, updatedAt: new Date().toISOString() }, null, 2));
  } catch { /* 写盘失败不影响主流程 */ }
}
loadState();

/* ---------------- 对外状态 ---------------- */
export function guardStatus() {
  return {
    mode: '安全模式',
    rate: Number(st.rate.toFixed(2)),
    maxRate: SAFE.maxRate,
    maxConcurrency: SAFE.maxConcurrency,
    inFlight: st.inFlight,
    totalOk: st.totalOk,
    totalFail: st.totalFail,
    downgrades: st.downgrades,
    budget: { limit: st.budget.limit, used: st.budget.used, enabled: st.budget.enabled, left: Math.max(0, st.budget.limit - st.budget.used) },
    tripped: st.trip ? { msg: st.trip.msg, code: st.trip.code, at: st.trip.at, until: st.trip.until, coolingDown: st.trip.until > Date.now(), leftSec: Math.max(0, Math.ceil((st.trip.until - Date.now()) / 1000)) } : null,
    detail: { rate: Number(dt.rate.toFixed(2)), maxRate: DETAIL_SAFE.maxRate, maxConcurrency: DETAIL_SAFE.maxConcurrency, inFlight: dt.inFlight, ok: dt.ok, fail: dt.fail },
  };
}

export function tripped() { return st.trip && st.trip.until > Date.now() ? st.trip : null; }

/** 人工确认解除熔断（仅解除冷却，不重置统计） */
export function resetTrip() {
  st.trip = null;
  st.okStreak = 0; st.failStreak = 0; st.recentMs = [];
  st.rate = SAFE.defaultRate;
  st.tokens = st.rate;
  st.lastRefill = Date.now();
  dt.rate = DETAIL_SAFE.defaultRate; dt.tokens = dt.rate; dt.lastRefill = Date.now(); dt.failStreak = 0;
  saveState();
}

/** 设置目标速率，强制夹在 [minRate, maxRate] 区间 */
export function setRate(perSec) {
  st.rate = clamp(perSec || SAFE.defaultRate, SAFE.minRate, SAFE.maxRate);
  st.tokens = Math.min(st.rate, st.tokens);
  return st.rate;
}

/** 并发上限：调用方想开多大都会被压到 maxConcurrency 以内 */
export function safeConcurrency(n) {
  return Math.round(clamp(n || SAFE.maxConcurrency, 1, SAFE.maxConcurrency));
}

/* ---------------- 请求预算 ---------------- */
export function beginBudget(limit) {
  st.budget = {
    limit: Math.round(clamp(limit || SAFE.defaultBudget, SAFE.minBudget, SAFE.maxBudget)),
    used: 0,
    enabled: true,
  };
  return st.budget;
}
export function endBudget() { st.budget.enabled = false; }
export function budgetLeft() { return st.budget.enabled ? Math.max(0, st.budget.limit - st.budget.used) : Infinity; }

export class BudgetExhausted extends Error {
  constructor() {
    super(`已达本次请求预算上限（${st.budget.limit} 次），已自动停止以免触发风控。请收窄条件（选具体区服/等级档/价格上限）后重试。`);
    this.fatal = true;
    this.code = 'BUDGET';
  }
}

/* ---------------- 限速 + 熔断检查（每次请求前调用） ---------------- */
export async function acquire() {
  if (st.trip && st.trip.until > Date.now()) {
    const e = new Error('已熔断：' + st.trip.msg + `（冷却至 ${new Date(st.trip.until).toLocaleString('zh-CN', { hour12: false })}）`);
    e.fatal = true; e.code = st.trip.code; e.tripped = true;
    throw e;
  }
  const checkBudget = () => { if (st.budget.enabled && st.budget.used >= st.budget.limit) throw new BudgetExhausted(); };
  checkBudget();                       // 快速失败：预算已用完就别排队等令牌
  for (; ;) {
    const now = Date.now();
    st.tokens = Math.min(st.rate * 2, st.tokens + (now - st.lastRefill) / 1000 * st.rate);
    st.lastRefill = now;
    if (st.tokens >= 1) { st.tokens -= 1; break; }
    await new Promise(r => setTimeout(r, Math.max(20, Math.round((1 - st.tokens) / st.rate * 1000))));
  }
  // 拿到令牌后再确认一次：并发下多个请求会在 await 处同时往下走，
  // 这里与下面的 used++ 之间没有 await，保证预算绝不超发。
  checkBudget();
  if (st.budget.enabled) st.budget.used++;
  st.inFlight++;
}

/* ---------------- 结果反馈（驱动自适应降速） ---------------- */
export function onSuccess(ms = 0) {
  st.inFlight = Math.max(0, st.inFlight - 1);
  st.totalOk++;
  st.okStreak++;
  st.failStreak = 0;
  st.recentMs.push(Number(ms) || 0);
  if (st.recentMs.length > 20) st.recentMs.shift();
  // 连续 12 次成功即微幅提速（上限 maxRate）。
  // 注意：藏宝阁单页响应本身就有 2~6 秒，若把恢复门槛设成"平均耗时 < 2.5s"，
  // 一旦降速就永远升不回去（实测卡在 0.72 请求/秒），所以这里只看成功连续数。
  if (st.okStreak >= 12) {
    if (st.rate < SAFE.maxRate) st.rate = Math.min(SAFE.maxRate, Number((st.rate + 0.2).toFixed(2)));
    st.okStreak = 0;
  }
}

/** 普通失败（超时/网络）→ 降速；连续失败 3 次 → 熔断 10 分钟 */
export function onFail(kind = 'network', msg = '') {
  st.inFlight = Math.max(0, st.inFlight - 1);
  st.totalFail++;
  st.failStreak++;
  st.okStreak = 0;
  if (st.rate > SAFE.minRate) { st.rate = Math.max(SAFE.minRate, Number((st.rate * 0.6).toFixed(2))); st.downgrades++; }
  if (st.failStreak >= 3) {
    trip('连续 ' + st.failStreak + ' 次请求失败' + (msg ? '（' + msg + '）' : '') + '，已暂停请求保护账号', 'NETWORK', SAFE.cooldownOther);
  }
}

/** 风控信号 → 立即熔断并写盘冷却 */
export function onRisk(kind, msg, code = '') {
  let cd = SAFE.cooldownOther;
  if (kind === 'freeze') cd = SAFE.cooldownFreeze;
  else if (kind === 'captcha') cd = SAFE.cooldownCaptcha;
  else if (kind === 'auth') cd = 0;          // 登录问题不需要冷却，重登即可
  trip(msg, code || kind.toUpperCase(), cd);
}

function trip(msg, code, cooldownMs) {
  const now = Date.now();
  st.trip = { at: now, until: now + (cooldownMs || 0), msg, code };
  st.rate = SAFE.minRate;
  st.inFlight = 0;              // 熔断后所有在途请求都作废，计数归零
  saveState();
  return st.trip;
}

export function releaseInFlight() { st.inFlight = Math.max(0, st.inFlight - 1); }

/* ================= 详情快车道（法宝详情） =================
 * 为什么允许比主通道快（2026-12-25 实测）：
 *   1) 列表接口（recommend.py）需要登录态，且风控是**账号级**的，必须慢慢来（主通道 1.2/s）；
 *   2) 法宝层数只能从角色详情拿：get_equip_desc → 307 → 静态 CDN。
 *      实测**不带 cookie 也能拿到 307**（3/3 成功，30/30 CDN 下载成功），
 *      说明这条链路与登录账号无关 → 不会把账号打到风控；
 *   3) 实测并发 8 时 307 端 7.75 请求/秒、CDN 端 5~8 条/秒，无任何限流/验证码信号。
 * 所以给详情单独一条车道：速率/并发独立（默认 10 请求/秒、并发 10），
 * 但**熔断与请求预算仍与主通道共用** —— 一旦出现风控信号（captcha/freeze/HTTP 403）
 * 立刻全局熔断，详情也一起停。
 */
export const DETAIL_SAFE = {
  defaultRate: 10,     // 请求/秒（实测 7.75/s 无风控，取 10 留一点余量）
  minRate: 1,
  maxRate: 12,         // 硬上限
  maxConcurrency: 10,  // 硬并发上限
};

const dt = {
  rate: DETAIL_SAFE.defaultRate,
  tokens: DETAIL_SAFE.defaultRate,
  lastRefill: Date.now(),
  inFlight: 0,
  ok: 0,
  fail: 0,
  failStreak: 0,
};

function tripError() {
  const e = new Error('已熔断：' + st.trip.msg + `（冷却至 ${new Date(st.trip.until).toLocaleString('zh-CN', { hour12: false })}）`);
  e.fatal = true; e.code = st.trip.code; e.tripped = true;
  return e;
}

/** 详情车道取令牌（熔断/预算与主通道共用） */
export async function acquireDetail() {
  if (st.trip && st.trip.until > Date.now()) throw tripError();
  const checkBudget = () => { if (st.budget.enabled && st.budget.used >= st.budget.limit) throw new BudgetExhausted(); };
  checkBudget();
  for (; ;) {
    const now = Date.now();
    dt.tokens = Math.min(dt.rate * 2, dt.tokens + (now - dt.lastRefill) / 1000 * dt.rate);
    dt.lastRefill = now;
    if (dt.tokens >= 1) { dt.tokens -= 1; break; }
    await new Promise(r => setTimeout(r, Math.max(15, Math.round((1 - dt.tokens) / dt.rate * 1000))));
  }
  checkBudget();
  if (st.budget.enabled) st.budget.used++;
  dt.inFlight++;
}

export function detailSuccess() { dt.inFlight = Math.max(0, dt.inFlight - 1); dt.ok++; dt.failStreak = 0; }

/** 详情失败：不触发全局熔断（多为网络/单条异常），连续 3 次只把详情车道降速 */
export function detailFail() {
  dt.inFlight = Math.max(0, dt.inFlight - 1); dt.fail++; dt.failStreak++;
  if (dt.failStreak >= 3) {
    dt.rate = Math.max(DETAIL_SAFE.minRate, Number((dt.rate * 0.5).toFixed(2)));
    dt.failStreak = 0;
    st.downgrades++;
  }
}

export function setDetailRate(perSec) {
  dt.rate = clamp(perSec || DETAIL_SAFE.defaultRate, DETAIL_SAFE.minRate, DETAIL_SAFE.maxRate);
  dt.tokens = Math.min(dt.rate, dt.tokens);
  return dt.rate;
}

export function detailStatus() {
  return { rate: Number(dt.rate.toFixed(2)), maxRate: DETAIL_SAFE.maxRate, maxConcurrency: DETAIL_SAFE.maxConcurrency, inFlight: dt.inFlight, ok: dt.ok, fail: dt.fail };
}

export function detailSafeConcurrency(n) {
  return Math.round(clamp(n || DETAIL_SAFE.maxConcurrency, 1, DETAIL_SAFE.maxConcurrency));
}
