/**
 * 藏宝阁角色扫描引擎（v2）
 *
 * 设计依据（2026-11 实测）：
 *  - recommend.py 每页恒 15 条（count/num_per_page/per_page 全部无效）
 *  - 单次查询 total_pages 硬上限 100（=1500 条），超出即"顶格"→ 数据不全
 *  - 服务端**只认** server_id（单值/逗号多值）与 level_min / level_max
 *    price_min/price_max、fabao_* 这些参数实测无效（响应与不加完全一致）
 *  - is_last_page 可靠，可用于提前结束
 *  - 吞吐约 0.7~1.2 请求/秒（服务端限流，并发再高无收益）
 *
 * 因此"快 + 全"的唯一办法是**把查询切成服务端能完整返回的小片**：
 *   shard = 服务器 × 等级区间；若某片仍顶格 100 页，就把等级区间二分再查，
 *   直到 total_pages < 100（或等级已收到单值），保证每片都能翻到底。
 */
import fs from 'node:fs';
import path from 'node:path';
import { query, createPool, PAGE_SIZE, normalize, parseFabaos, fetchEquipDesc, refreshCookie, guardStatus } from './api.mjs';
import { beginBudget, endBudget, BudgetExhausted, DETAIL_SAFE } from './guard.mjs';

export const LEVEL_BANDS = [
  { key: '0-69', label: '0-69', min: 0, max: 69 },
  { key: '70-109', label: '70-109', min: 70, max: 109 },
  { key: '110-129', label: '110-129', min: 110, max: 129 },
  { key: '130-159', label: '130-159', min: 130, max: 159 },
  { key: '160-175', label: '160-175', min: 160, max: 175 },
];

const HARD_CAP = 100;          // total_pages 顶格阈值
// 账号保护优先：藏宝阁限流是账号级的，并发再高没有收益，只会触发风控冻结。
// 默认 3 个在途请求（硬上限 4，见 guard.SAFE.maxConcurrency）。
const DEFAULT_CONCURRENCY = 3;

/**
 * 价格切分点（单位：分）。藏宝阁价号呈极端长尾：低价段密集、高价段稀疏，
 * 所以按"预算档"固定切点比等分更有效，且能直接落成"预算 ≤ X 元"的语义。
 */
const PRICE_CUTS = [0, 30000, 80000, 150000, 300000, 600000, 1000000, 2000000, 4000000, 10000000, 30000000, 100000000];

/** 把 [lo,hi] 价格区间按切点拆成两半；拆不动返回 null */
function splitPrice(lo, hi) {
  const loN = Math.max(0, Number(lo) || 0);
  const up = hi == null || hi === '' ? 100000000 : Number(hi);
  if (!(up > loN) || up - loN < 20000) return null;   // 跨度 < 200 元，价格维度已切完
  const mid = PRICE_CUTS.find(c => c > loN + 9000 && c < up - 9000);
  if (mid != null) return [{ lo: loN, hi: mid }, { lo: mid, hi: up === 100000000 ? null : up }];
  const m = Math.round((loN + up) / 2);
  if (m <= loN + 9000 || m >= up - 9000) return null;
  return [{ lo: loN, hi: m }, { lo: m, hi: up === 100000000 ? null : up }];
}

/** 把等级区间拆成若干 shard 的种子（高等级档优先，先出高价值结果）
 *  priceMin/priceMax 单位：分，作为分片的价格边界下推到服务端（能大幅减少请求量）
 */
export function seedShards(serverIds, bands, priceMin = 0, priceMax = null) {
  const out = [];
  const pLo = Math.max(0, Number(priceMin) || 0);
  const pHi = priceMax == null || priceMax === '' ? null : Number(priceMax);
  const desc = bands.slice().sort((a, b) => b.min - a.min);
  for (const b of desc) {
    for (const sid of serverIds) out.push({ serverId: sid, lo: b.min, hi: b.max, pLo, pHi, pages: 0, page1: null, done: false });
  }
  return out;
}

const fmtYuan = (fen) => (fen == null || fen === '' ? '不限' : (Number(fen) / 100).toFixed(0) + '元');

export function makeJobId() {
  return 'j' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

/**
 * 执行一次扫描任务（异步，通过 job 对象回写进度）。
 * job 结构见 createJob()。
 */
export function createJob(opts) {
  const job = {
    id: makeJobId(),
    createdAt: Date.now(),
    startedAt: 0,
    endedAt: 0,
    state: 'pending',            // pending | running | done | canceled | error
    error: '',
    cancel: false,
    concurrency: opts.concurrency || DEFAULT_CONCURRENCY,
    scopeLabel: opts.scopeLabel || '',
    bandsLabel: opts.bandsLabel || '',
    serverIds: opts.serverIds || [],
    bands: opts.bands || [],
    // 进度
    shardsTotal: 0,
    shardsDone: 0,
    pagesTotal: 0,
    pagesDone: 0,
    reqOk: 0,
    reqFail: 0,
    records: 0,                  // 抓到的角色条数
    hits: 0,                     // 满足法宝条件的条数
    // 详情阶段（列表接口 2026-12 起不再返回法宝描述，法宝层数只能逐个角色查详情）
    detailTotal: 0,              // 需要查详情的候选数
    detailDone: 0,               // 已查完（含复用缓存）
    detailReused: 0,             // 其中复用旧缓存（没发请求）的条数
    detailFailed: 0,             // 详情取数失败条数
    detailTruncated: 0,          // 超过单次上限没查的候选数（>0 表示可能不全）
    detailStartedAt: 0,          // 详情阶段开始时刻（用于按实测速度估 ETA）
    prefetch: false,             // 是否「预热缓存」模式（抓全部角色，不筛法宝）
    truncated: 0,                // 无法再切且顶格的分片数（>0 表示可能不全）
    budgetHit: false,            // 是否因请求预算/风控被提前叫停（结果不完整）
    log: [],
    results: [],                 // 命中的归一化记录
    _all: [],                    // 全部抓到的记录（供缓存全量落盘）
  };
  return job;
}

export function jobPublic(job) {
  return {
    id: job.id,
    state: job.state,
    error: job.error,
    prefetch: !!job.prefetch,
    scopeLabel: job.scopeLabel,
    bandsLabel: job.bandsLabel,
    elapsedMs: (job.endedAt || Date.now()) - (job.startedAt || Date.now()),
    shardsTotal: job.shardsTotal,
    shardsDone: job.shardsDone,
    pagesTotal: job.pagesTotal,
    pagesDone: job.pagesDone,
    reqOk: job.reqOk,
    reqFail: job.reqFail,
    records: job.records,
    hits: job.hits,
    detailTotal: job.detailTotal || 0,
    detailDone: job.detailDone || 0,
    detailReused: job.detailReused || 0,
    detailFailed: job.detailFailed || 0,
    detailTruncated: job.detailTruncated || 0,
    truncated: job.truncated || 0,
    budgetHit: !!job.budgetHit,
    log: job.log.slice(-60),
    // 预测：按当前吞吐估算剩余秒数
    etaSec: estimateEta(job),
    guard: guardStatus(),
  };
}

function estimateEta(job) {
  const elapsed = ((job.endedAt || Date.now()) - (job.startedAt || 0)) / 1000;
  if (!job.startedAt || elapsed <= 0.5) return null;
  const remainPages = Math.max(0, job.pagesTotal - job.pagesDone);
  // 详情阶段：列表页翻完了，剩下的是逐角色查详情。
  // 优先按**详情阶段实测速度**估（快车道并发 10，速度取决于 CDN 响应，不是主通道限速）
  if (remainPages === 0 && job.detailTotal > job.detailDone) {
    const left = job.detailTotal - job.detailDone;
    const spent = (Date.now() - (job.detailStartedAt || job.startedAt)) / 1000;
    const measured = job.detailDone > 0 ? job.detailDone / Math.max(1, spent) : 0;
    const fallback = Math.min(guardStatus().detail?.rate || 10, DETAIL_SAFE.maxConcurrency) * 0.6;  // 实测吞吐约 0.6×并发
    return Math.round(left / Math.max(1, measured || fallback));
  }
  const rate = job.pagesDone / elapsed;      // 页/秒
  if (rate <= 0 || remainPages === 0) return null;
  // 还有未探明的 shard：粗略按已探明 shard 平均页数补齐
  const unprobed = Math.max(0, job.shardsTotal - job.shardsDone);
  return Math.round(remainPages / rate + unprobed * 0.6);
}

function pushLog(job, s) {
  job.log.push(`[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${s}`);
  if (job.log.length > 400) job.log.splice(0, 200);
}

/**
 * 主扫描流程。
 * @param {object} job      createJob() 产出的对象，进度直接写进去
 * @param {object} opts     { serverIds, bands, cfg, match: (rec)=>bool, poolLimit }
 */
export async function runScan(job, opts) {
  const { serverIds, bands, cfg, match, poolLimit, priceMin, priceMax, requestBudget } = opts;
  // prefetch = 「预热缓存」模式：不做任何法宝筛选，只把这个范围内**所有角色**连同法宝详情抓下来存进本地缓存。
  // 之后同样的条件再查就是纯本地查询（秒出、不发请求、零风控）。
  const prefetch = !!opts.prefetch;
  job.prefetch = prefetch;
  job.state = 'running';
  job.startedAt = Date.now();
  const pool = createPool(poolLimit || job.concurrency);
  const seen = new Map();               // eid -> record
  const queue = seedShards(serverIds, bands, priceMin, priceMax);
  job.shardsTotal = queue.length;
  const bud = beginBudget(requestBudget);
  pushLog(job, prefetch
    ? `开始预热缓存：${serverIds.length} 个服务器 × ${bands.length} 个等级档 = ${queue.length} 个分片，抓范围内全部角色（不筛法宝）`
    : `开始扫描：${serverIds.length} 个服务器 × ${bands.length} 个等级档 = ${queue.length} 个分片`);
  pushLog(job, `账号保护：列表页限速 ${guardStatus().rate} 请求/秒（并发 ≤ ${guardStatus().maxConcurrency}），法宝详情走免登录快车道，本次请求预算 ${bud.limit} 次（用完自动停，不会超发）`);

  const fatal = (e) => { const err = e; err.fatal = true; return err; };

  async function fetchPage(shard, page, retry = 2) {
    for (let i = 0; i <= retry; i++) {
      if (job.cancel) throw fatal(new Error('已取消'));
      try {
        const r = await query(
          { serverIds: [shard.serverId], levelMin: shard.lo, levelMax: shard.hi, priceMin: shard.pLo, priceMax: shard.pHi, page },
          { sockets: poolLimit || job.concurrency, retry: 0, pool }
        );
        job.reqOk++;
        return r;
      } catch (e) {
        if (e.fatal) throw e;
        job.reqFail++;
        if (i === retry) throw e;
        await new Promise(r => setTimeout(r, 500 * (i + 1)));
      }
    }
  }

  function absorb(shard, list) {
    for (const it of list) {
      const rec = normalize(it, cfg);
      rec.band = `${shard.lo}-${shard.hi}`;
      if (seen.has(rec.eid)) continue;
      seen.set(rec.eid, rec);
      job.records++;
      job._all.push(rec);
      if (!prefetch && match(rec)) {
        job.hits++;
        rec._hit = true;
        job.results.push(rec);
      }
    }
  }

  // 分片处理：先探页数，顶格则二分等级，否则翻完
  async function handleShard(shard) {
    let first;
    try {
      first = await fetchPage(shard, 1);
    } catch (e) {
      if (e.fatal) throw e;
      job.shardsDone++;
      pushLog(job, `分片 ${shard.serverId} 等级 ${shard.lo}-${shard.hi} 第1页失败：${e.message}`);
      return;
    }
    if (first.empty) { job.shardsDone++; return; }
    let tp = first.totalPages || 1;
    // 顶格（≥100 页 = 1500 条上限）→ 必须再切，否则数据一定不全
    // 切分优先级：价格维度（更均匀、且语义直观）→ 等级维度 → 都切不动则翻满 100 页并告警
    if (tp >= HARD_CAP) {
      absorb(shard, first.list);
      job.pagesDone += 1;
      const subs = [];
      const ps = splitPrice(shard.pLo, shard.pHi);
      if (ps) {
        for (const x of ps) subs.push({ ...shard, pLo: x.lo, pHi: x.hi, pages: 0, page1: null, done: false });
        pushLog(job, `分片 服${shard.serverId} 等级${shard.lo}-${shard.hi} 价格${fmtYuan(shard.pLo)}-${fmtYuan(shard.pHi)} 顶格 ${tp} 页 → 按价格二分`);
      } else if (shard.hi > shard.lo) {
        const mid = Math.floor((shard.lo + shard.hi) / 2);
        subs.push({ ...shard, lo: shard.lo, hi: mid, pages: 0, page1: null, done: false });
        subs.push({ ...shard, lo: mid + 1, hi: shard.hi, pages: 0, page1: null, done: false });
        pushLog(job, `分片 服${shard.serverId} 等级${shard.lo}-${shard.hi} 顶格 ${tp} 页 → 按等级二分`);
      } else {
        job.truncated = (job.truncated || 0) + 1;
        pushLog(job, `⚠ 分片 服${shard.serverId} 等级${shard.lo}-${shard.hi} 价格${fmtYuan(shard.pLo)}-${fmtYuan(shard.pHi)} 已无法再切且顶格，最多取 ${HARD_CAP} 页`);
        tp = HARD_CAP;
        await drainRest(shard, tp);
        job.shardsDone += 1;
        return;
      }
      job.shardsTotal += subs.length - 1;
      job.shardsDone += 1;
      for (const s of subs) queue.push(s);
      return;
    }
    absorb(shard, first.list);
    job.pagesDone += 1;
    job.pagesTotal += tp;
    await drainRest(shard, tp);
    job.shardsDone += 1;
    if (job.shardsDone % 5 === 0 || job.shardsDone === job.shardsTotal) {
      pushLog(job, `进度 ${job.shardsDone}/${job.shardsTotal} 分片，${job.pagesDone}/${job.pagesTotal} 页，累计 ${job.records} 个角色，命中 ${job.hits}`);
    }
  }

  /** 抓该分片剩余页（2..tp） */
  async function drainRest(shard, tp) {
    const rest = [];
    for (let p = 2; p <= tp; p++) rest.push(p);
    await Promise.all(rest.map(async (p) => {
      try {
        const r = await fetchPage(shard, p);
        absorb(shard, r.list);
      } catch (e) {
        if (e.fatal) throw e;
        pushLog(job, `分片 服${shard.serverId} 等级${shard.lo}-${shard.hi} 第 ${p} 页失败：${e.message}`);
      } finally {
        job.pagesDone += 1;
      }
    }));
  }

  /**
   * 第二阶段：法宝/灵宝详情。
   * 2026-12-22 起藏宝阁列表接口不再返回 large_equip_desc（法宝描述字段整个消失），
   * 列表里拿不到任何法宝/灵宝信息 → 只能对每个候选角色查一次角色详情拿 equip_desc 再解码解析。
   * 代价：1 请求/角色（旧缓存里已有法宝数据的直接复用，不发请求）。
   */
  // 单次任务最多查多少个（防止全服扫描失控）。prefetch 模式下范围内全部角色都要查，给更大的额度。
  const DETAIL_CAP = prefetch ? (Number(opts.detailCap) || 4000) : 1500;
  const DESC_TTL = 6 * 3600 * 1000;   // 详情结果（含「确实没有法宝」）缓存 6 小时，重扫同区不再重复查
  async function runDetailPhase() {
    // prefetch：范围内的**所有**角色都要查详情（缓存才完整）；普通扫描只查还没命中的候选
    const cands = prefetch ? job._all : job._all.filter(r => !r._hit);
    job.detailTotal = cands.length;
    if (!cands.length) return;
    job.detailStartedAt = Date.now();
    const cached = opts.cachedFabaos instanceof Map ? opts.cachedFabaos : null;
    const capped = cands.slice(0, DETAIL_CAP);
    job.detailTruncated = Math.max(0, cands.length - capped.length);
    pushLog(job, `法宝详情阶段：${cands.length} 个${prefetch ? '角色（全部，预热缓存用）' : '候选'}，逐个查角色详情解析法宝/灵宝层数（走免登录快车道，约 6~10 个/秒）`
      + (job.detailTruncated ? `；超过单次上限 ${DETAIL_CAP}，本次只查前 ${DETAIL_CAP} 个` : ''));
    let idx = 0;
    // 快车道并发（guard.DETAIL_SAFE.maxConcurrency = 10）。
    // 依据：get_equip_desc 免登录也能 307，与账号无关；实测并发 8 时 7.75 请求/秒、无风控信号。
    const workerCount = Math.max(2, Math.min(Number(opts.detailConcurrency) || DETAIL_SAFE.maxConcurrency, DETAIL_SAFE.maxConcurrency));
    const work = async () => {
      for (; ;) {
        if (job.cancel) return;
        const i = idx++;
        if (i >= capped.length) return;
        const rec = capped[i];
        const prev = cached && cached.get(rec.eid);
        // 复用条件：① 旧缓存里已有法宝数据；② 或 6 小时内查过详情（哪怕结果是「没有法宝」）
        const hasFabaos = !!(prev && prev.fabaos && prev.fabaos.length);
        const freshDesc = !!(prev && prev.at && Date.now() - Date.parse(prev.at) < DESC_TTL);
        if (hasFabaos || freshDesc) {
          rec.fabaos = (prev.fabaos || []);
          if (freshDesc) rec.descAt = prev.at;
          job.detailReused++;
        } else {
          try {
            const desc = await fetchEquipDesc({ serverId: rec.serverId, eid: rec.eid });
            job.reqOk++;
            rec.fabaos = desc ? parseFabaos(desc, cfg) : [];
            rec.descAt = new Date().toISOString();   // 标记「已用详情解析过」，供下次 6 小时内复用
          } catch (e) {
            if (e.fatal || e.code === 'BUDGET') throw e;
            job.reqFail++; job.detailFailed++;
            if (job.detailFailed <= 3) pushLog(job, `详情取数失败（${rec.eid}）：${e.message}`);
          }
        }
        job.detailDone++;
        if (!prefetch && !rec._hit && match(rec)) {
          job.hits++;
          rec._hit = true;
          job.results.push(rec);
        }
        if (job.detailDone % 25 === 0) {
          pushLog(job, `详情进度 ${job.detailDone}/${capped.length}（复用缓存 ${job.detailReused}，失败 ${job.detailFailed}），命中 ${job.hits}`);
        }
      }
    };
    const ws = [];
    for (let i = 0; i < workerCount; i++) ws.push(work());
    await Promise.all(ws);
    pushLog(job, `法宝详情阶段完成：${job.detailDone}/${capped.length}（复用缓存 ${job.detailReused}，失败 ${job.detailFailed}），${prefetch ? '已写入缓存' : '命中 ' + job.hits}，用时 ${((Date.now() - job.detailStartedAt) / 1000).toFixed(1)}s（并发 ${workerCount}）`);
  }

  try {
    // 分片本身也并行，但控制总并发
    const runner = async () => {
      while (queue.length) {
        if (job.cancel) return;
        const shard = queue.shift();
        // 二次确认：可能被 applyQueue 追加
        await handleShard(shard);
      }
    };
    const workers = [];
    for (let i = 0; i < Math.max(2, Math.min(poolLimit || job.concurrency, 3)); i++) workers.push(runner());
    await Promise.all(workers);
    if (!job.cancel && opts.detail !== false) await runDetailPhase();
    job.state = job.cancel ? 'canceled' : 'done';
  } catch (e) {
    if (e instanceof BudgetExhausted || e.code === 'BUDGET') {
      // 预算用完/风控触发：优雅收尾，已抓到的结果照常展示，并明确标注"不完整"
      job.state = 'done';
      job.budgetHit = true;
      job.error = e.message;
      pushLog(job, '⏹ ' + e.message);
    } else if (e.tripped) {
      job.state = 'done';
      job.budgetHit = true;
      job.error = e.message;
      pushLog(job, '⏹ 账号保护已熔断：' + e.message);
    } else if (e.message === '已取消' || job.cancel) { job.state = 'canceled'; }
    else { job.state = 'error'; job.error = e.message; pushLog(job, '出错：' + e.message); }
  } finally {
    endBudget();
    job.endedAt = Date.now();
    if (job.truncated > 0) pushLog(job, `⚠ 有 ${job.truncated} 个分片已无法再切且顶格 100 页，该范围内可能仍有遗漏；可加价格/等级条件收窄后重查`);
    pushLog(job, `${job.state === 'done' ? '扫描完成' : job.state === 'canceled' ? '已取消' : '中断'}：${job.records} 个角色，命中 ${job.hits}，耗时 ${((job.endedAt - job.startedAt) / 1000).toFixed(1)}s`);
  }
  return job;
}

/* ================= 缓存 ================= */
const CACHE_VERSION = 2;
const MAX_RECORDS = 120000;

export function loadCache(dataDir) {
  const file = path.join(dataDir, 'scan_cache_v2.json');
  if (!fs.existsSync(file)) return { version: CACHE_VERSION, servers: {}, records: {}, updatedAt: '' };
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (j.version !== CACHE_VERSION) return { version: CACHE_VERSION, servers: {}, records: {}, updatedAt: '' };
    return j;
  } catch { return { version: CACHE_VERSION, servers: {}, records: {}, updatedAt: '' }; }
}

export function saveCache(dataDir, cache) {
  const file = path.join(dataDir, 'scan_cache_v2.json');
  // 裁掉超量记录（按扫描时间保留最新）
  const keys = Object.keys(cache.records);
  if (keys.length > MAX_RECORDS) {
    const sorted = keys.map(k => cache.records[k]).sort((a, b) => String(b.scannedAt || '').localeCompare(String(a.scannedAt || '')));
    cache.records = {};
    for (const r of sorted.slice(0, MAX_RECORDS)) cache.records[r.eid] = r;
  }
  cache.updatedAt = new Date().toISOString();
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(cache), 'utf8');
}

/** 把一次扫描结果并入缓存 */
export function mergeIntoCache(cache, records, serverIds) {
  const now = new Date().toISOString();
  for (const r of records) {
    const { raw, ...rest } = r;   // raw 是原始报文，太大，不入缓存
    cache.records[r.eid] = { ...rest, scannedAt: now };
  }
  for (const sid of serverIds) {
    cache.servers[String(sid)] = { lastAt: now, count: (cache.servers[String(sid)]?.count || 0) };
  }
  return cache;
}

export { refreshCookie, PAGE_SIZE };
