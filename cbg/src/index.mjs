#!/usr/bin/env node
/**
 * 藏宝阁法宝筛选器（梦幻西游）
 * 在「已登录藏宝阁」的浏览器里全服搜索角色 → 解析每个角色的法宝（名称 + 境界层数）
 * → 按「法宝名称 + 最低层数」过滤 → 输出 控制台表格 / CSV / HTML 报告。
 *
 * 用法示例：
 *   node src/index.mjs --fabao 仓颉神木 --min 20
 *   node src/index.mjs --fabao 仓颉神木 --min 20 --pages 100 --max-price 5000
 *   node src/index.mjs --fabao 仓颉神木 --min 20 --from-page 1 --to-page 40     分批续跑（结果累积）
 *   node src/index.mjs --fabao 仓颉神木 --min 20 --report-only                  直接用缓存出报告
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { detectPort, attach, evaluate, gotoCbgSearchPage, hasLoginState } from './cdp.mjs';
import { loadFabaoConfig, resolveFabaoId } from './fabao-config.mjs';
import { loadServers, matchAreas, matchServers, buildServerParam } from './servers.mjs';
import { openInBrowser } from './open.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
const CACHE_FILE = path.join(DATA_DIR, 'scan_cache.json');

/* ---------------- 参数 ---------------- */
function parseArgs(argv) {
  const o = {
    fabao: '仓颉神木', min: 20, max: null,
    pages: 100, sort: '', cdp: null, batch: 2, sweep: true, orderPreset: null,
    fromPage: null, toPage: null, reportOnly: false,
    minLevel: null, maxLevel: null, maxPrice: null, minPrice: null,
    out: path.join(ROOT, 'output'), refreshConfig: false, quiet: false, keepCache: true,
    open: false,
    // 区服条件（默认全服）
    area: null, server: null, areaId: [], serverId: [],
    listAreas: false, listServers: null, refreshServers: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    switch (a) {
      case '--fabao': o.fabao = next(); break;
      case '--min': o.min = Number(next()); break;
      case '--max': o.max = Number(next()); break;
      case '--pages': o.pages = Number(next()); break;
      case '--sort': o.sort = next(); break;
      case '--order': o.orderPreset = next(); break;
      case '--sweep': o.sweep = true; o.sweepExplicit = true; break;
      case '--fast': o.sweep = false; o.sweepExplicit = true; break;
      case '--cdp': o.cdp = Number(next()); break;
      case '--batch': o.batch = Number(next()); break;
      case '--from-page': o.fromPage = Number(next()); break;
      case '--to-page': o.toPage = Number(next()); break;
      case '--report-only': o.reportOnly = true; break;
      case '--min-level': o.minLevel = Number(next()); break;
      case '--max-level': o.maxLevel = Number(next()); break;
      case '--max-price': o.maxPrice = Number(next()); break;
      case '--min-price': o.minPrice = Number(next()); break;
      case '--out': o.out = path.resolve(next()); break;
      case '--refresh-config': o.refreshConfig = true; break;
      case '--area': o.area = (o.area || []).concat(next().split(/[,，、\s]+/).filter(Boolean)); break;
      case '--server': o.server = (o.server || []).concat(next().split(/[,，、\s]+/).filter(Boolean)); break;
      case '--area-id': o.areaId.push(...next().split(',').filter(Boolean)); break;
      case '--server-id': o.serverId.push(...next().split(',').filter(Boolean)); break;
      case '--list-areas': o.listAreas = true; break;
      case '--list-servers': o.listServers = next(); break;
      case '--refresh-servers': o.refreshServers = true; break;
      case '--clear-cache': o.clearCache = true; break;
      case '--quiet': o.quiet = true; break;
      case '--open': o.open = true; break;
      case '-h': case '--help': printHelp(); process.exit(0);
      default:
        if (a.startsWith('--')) { console.error('未知参数:', a); process.exit(2); }
    }
  }
  return o;
}

function printHelp() {
  console.log(`藏宝阁法宝筛选器
用法: node src/index.mjs [选项]
  --fabao <名称|ID>   要查找的法宝，默认 仓颉神木（支持配置里的任意法宝/灵宝名）
  --min <层数>        最低境界层数，默认 20

区服（不写 = 全服）：
  --area <大区>       按大区搜索，如 "北京1区"（自动展开该区全部服务器）
  --server <服务器>   按服务器搜索，如 "2008"、"生日快乐"
  --area-id <id>      大区 id（等价 --area，可用 --list-areas 查）
  --server-id <id>    服务器 id（等价 --server）
  --list-areas        列出所有大区及 id
  --list-servers <大区|id>  列出该大区下所有服务器及 id
  --refresh-servers   重新抓取区服映射（默认 7 天自动更新）
  图形界面：双击 启动界面.bat（或 node src/web.mjs --open），在网页里按条件搜索
  --pages <页数>      扫描页数（每页15个角色，最多100页 ≈ 1500个），默认 100
  --from-page/--to-page  分批扫描区间（结果累积在 data/scan_cache.json）
  --batch <n>         每批并发页数，默认 2，硬上限 3（账号保护：藏宝阁限流是账号级的，加大只会触发风控）
  --sort <排序>       追加一种排序："price ASC" / "price DESC" / "selling_time DESC"
  --sweep             多种排序各扫一轮、结果合并去重（默认开启，覆盖最全）
  --fast              只扫默认排序的一轮（快，覆盖窄）
  --min-level <等级>  角色等级下限（如 129）；--max-price <元> 价格上限
  --report-only       不扫描，直接用已有缓存出报告
  --clear-cache       清空扫描缓存后重新开始
  --cdp <端口>        指定浏览器调试端口（默认自动探测）
  --out <目录>        报告输出目录，默认 ./output
  --open              生成后自动用浏览器打开 HTML 报告
  --refresh-config    强制刷新本地法宝名称配置`);
}

/* ---------------- 扫描 ---------------- */
const PAGE_EXPR = (page, extra) => `(async function(){
  var url='/cgi-bin/recommend.py?act=recommd_by_role&search_type=overall_search_role&count=15&page=${page}&view_loc=overall_search${extra ? '&' + extra : ''}';
  var r = await fetch(url, {credentials:'include'});
  var txt = await r.text();
  var j; try { j = JSON.parse(txt); } catch(e) { return {error:'bad_json', head: txt.slice(0,200)}; }
  if (j.status !== 1) return {error:'status_'+j.status, msg:j.msg||'', code:j.status_code||''};
  if (typeof decode_desc !== 'function') return {error:'no_decoder'};
  var out = [];
  (j.equip_list||[]).forEach(function(it){
    var desc=''; try { desc = decode_desc(it.desc||''); } catch(e){ desc=''; }
    var blk = '';
    var i = desc.indexOf('"fabao":');
    if (i >= 0) {
      var s = desc.indexOf('(', i), d = 0;
      for (var q = s; q < desc.length; q++) {
        var c = desc[q];
        if (c === '(' || c === '[') d++;
        else if (c === ')' || c === ']') { d--; if (d === 0) { blk = desc.slice(s, q+1); break; } }
      }
    }
    out.push({ eid: it.eid, serverid: it.serverid, ordersn: it.game_ordersn,
               price: it.price, level: it.equip_level, area: it.area_name, server: it.server_name,
               role_name: it.equip_name, selling_time: it.selling_time,
               highlight: (it.highlights||[]).map(function(h){ return h[0]; }).join(' / '),
               b64: btoa(unescape(encodeURIComponent(blk))) });
  });
  return { total_pages: j.total_pages, status: j.status, items: out };
})()`;

/** 排序预设（避免命令行里带空格还要转义）：--order price_asc / price_desc / new */
const ORDER_PRESETS = {
  price_asc: 'price ASC',
  price_desc: 'price DESC',
  new: 'selling_time DESC',
};

/** 接口只暴露前 100 页（约 1500 条），换排序各扫一遍可显著扩大覆盖，结果按 eid 去重合并 */
const SWEEP_ORDERS = [
  { label: '默认', extra: '' },
  { label: 'price ASC', extra: '&order_by=' + encodeURIComponent('price ASC') },
  { label: 'price DESC', extra: '&order_by=' + encodeURIComponent('price DESC') },
  { label: 'selling_time DESC', extra: '&order_by=' + encodeURIComponent('selling_time DESC') },
];

function loadCache() {  if (!fs.existsSync(CACHE_FILE)) return new Map();
  try {
    const j = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    return new Map((j.rows || []).map(r => [r.eid, r]));
  } catch { return new Map(); }
}
function saveCache(rows) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(CACHE_FILE, JSON.stringify({ updatedAt: new Date().toISOString(), rows: [...rows.values()] }), 'utf8');
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** 上架时间：接口可能给秒级时间戳，也可能给 "2026-11-14 20:28:17" 字符串 */
function fmtTime(v) {
  if (v == null || v === '') return '';
  if (typeof v === 'number') return new Date(v * 1000).toLocaleString('zh-CN');
  const s = String(v);
  if (/^\d+$/.test(s)) { const n = Number(s); return new Date((n < 1e12 ? n * 1000 : n)).toLocaleString('zh-CN'); }
  return s;
}

/** 抓单页：自带重试；登录态/页面异常等致命错误直接抛出 */
async function fetchPage(send, page, extra, { timeoutMs = 30000, retries = 4 } = {}) {
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const v = await evaluate(send, PAGE_EXPR(page, extra), { timeoutMs });
      if (!v) throw new Error('空响应');
      if (v.error === 'status_2') throw new Error('登录态失效，请在浏览器里重新登录藏宝阁');
      if (v.error === 'status_3' || /验证码/.test(v.msg || '') || v.code === 'CAPTCHA_AUTH') {
        throw new Error('藏宝阁要求输入验证码（访问太频繁被风控）。请在那个 Chrome 窗口里打开藏宝阁搜索页、手动搜一次并通过验证码，然后重跑；已有数据都在缓存里，可先用 --report-only 出报告');
      }
      if (v.error === 'no_decoder') throw new Error('当前页面不是藏宝阁页面，无法解码角色数据');
      if (v.error) throw new Error('接口返回异常: ' + JSON.stringify(v));
      return v;
    } catch (e) {
      const msg = e.message || '';
      if (/登录态失效|不是藏宝阁|验证码/.test(msg)) throw e;
      lastErr = e;
      if (attempt < retries) await sleep(500 * attempt + Math.random() * 400);
    }
  }
  throw new Error(`第 ${page} 页抓取失败：${lastErr && lastErr.message}`);
}

async function scan(send, opts, onProgress) {
  const rows = loadCache();
  const limit = Math.min(opts.toPage || opts.pages, 100);
  const from = Math.max(1, opts.fromPage || 1);
  const batch = Math.min(3, Math.max(1, opts.batch || 2));   // 账号保护：并发批不超过 3
  const orders = opts.sweep
    ? [...SWEEP_ORDERS, ...(opts.sort ? [{ label: opts.sort, extra: `&order_by=${encodeURIComponent(opts.sort)}` }] : [])]
    : [{ label: opts.sort || '默认', extra: opts.sort ? `&order_by=${encodeURIComponent(opts.sort)}` : '' }];
  if (opts.orderPreset) {
    const extra = `&order_by=${encodeURIComponent(ORDER_PRESETS[opts.orderPreset])}`;
    orders.length = 0;
    orders.push({ label: ORDER_PRESETS[opts.orderPreset], extra });
  }

  // 区服条件（server_id 支持逗号多值；接口实测 area_id 无效，故统一展开成 server_id 列表）
  const scope = opts.serverParam ? '&server_id=' + encodeURIComponent(opts.serverParam) : '';
  if (scope) for (const o of orders) o.extra = (o.extra || '') + scope;

  const failed = [];
  let totalPages = 100;
  // 进度里显示「本次区服范围内的角色数」（缓存可能混有全服数据）
  const countScoped = () => (opts.allowSids
    ? [...rows.values()].filter(r => opts.allowSids.has(String(r.serverid))).length
    : rows.size);
  const absorb = v => {
    for (const it of v.items || []) {
      if (rows.has(it.eid)) continue;
      it.fabaoBlock = Buffer.from(it.b64, 'base64').toString('utf8');
      delete it.b64;
      rows.set(it.eid, it);
    }
  };

  for (const o of orders) {
    // 每轮排序先探第 1 页：拿总页数 + 确认登录/解码正常
    const first = await fetchPage(send, 1, o.extra, { timeoutMs: 45000 });
    totalPages = Math.min(first.total_pages || 1, 100);
    absorb(first);
    saveCache(rows);
    onProgress && onProgress({ order: o.label, scannedPages: 1, totalPages, characters: countScoped(), failed: failed.length });

    const upperLimit = Math.min(limit, totalPages);
    let emptyStreak = 0;
    for (let p = 2; p <= upperLimit; p += batch) {
      const pages = [];
      for (let q = p; q <= Math.min(p + batch - 1, upperLimit); q++) pages.push(q);
      const results = await Promise.all(pages.map(pg =>
        fetchPage(send, pg, o.extra).then(v => ({ pg, v })).catch(e => ({ pg, error: e.message }))
      ));
      let emptyBatch = true;
      for (const r of results) {
        if (r.error) { failed.push({ order: o.label, page: r.pg, extra: o.extra, error: r.error }); continue; }
        if ((r.v.items || []).length) emptyBatch = false;
        absorb(r.v);
      }
      saveCache(rows);
      onProgress && onProgress({
        order: o.label, scannedPages: Math.min(p + batch - 1, upperLimit), totalPages,
        characters: countScoped(), failed: failed.length,
      });
      // 区服过滤后页数往往虚高（接口固定回 100 页），连续两批全空即认为该排序到底
      if (emptyBatch) { if (++emptyStreak >= 2) break; } else emptyStreak = 0;
      await sleep(1200 + Math.random() * 600);   // 账号保护：批间隔 ≥1.2s，整体约 1.3 请求/秒
    }
  }

  // 失败页再补一轮（慢速串行）
  if (failed.length) {
    const retry = [...failed];
    failed.length = 0;
    onProgress && onProgress({ order: '补抓', scannedPages: limit, totalPages, characters: countScoped(), failed: retry.length, retrying: true });
    for (const f of retry) {
      try { absorb(await fetchPage(send, f.page, f.extra, { timeoutMs: 45000, retries: 2 })); }
      catch (e) { failed.push(f); }
      await sleep(200);
    }
    saveCache(rows);
  }
  return { rows: [...rows.values()], totalPages, failed, orders: orders.map(o => o.label) };
}

/* ---------------- 解析法宝 ---------------- */
const ENTRY_RE = /(\d+):\(\["cDesc":"((?:[^"\\]|\\.)*)","iType":(\d+)/g;

function parseFabaos(block, cfg) {
  const list = [];
  ENTRY_RE.lastIndex = 0;
  let m;
  while ((m = ENTRY_RE.exec(block || ''))) {
    const pos = Number(m[1]);
    const desc = m[2].replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    const type = Number(m[3]);
    const lv = /第#G(\d+)#Y层/.exec(desc);
    const name = cfg.fabao[type]?.name || cfg.lingbao[type]?.name || ('未知法宝#' + type);
    list.push({ pos, type, name, level: lv ? Number(lv[1]) : null, desc });
  }
  return list;
}

/* ---------------- 输出 ---------------- */
const linkOf = r => `https://xyq.cbg.163.com/equip?s=${r.serverid}&eid=${encodeURIComponent(r.eid)}&view_loc=overall_search&o`;

function toCsv(rows) {
  const head = ['区服', '价格(元)', '角色等级', '法宝层数', '其他法宝', '角色ID', '上架时间', '链接'];
  const line = a => a.map(v => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',');
  return [line(head), ...rows.map(r => line([
    r.area + '-' + r.server, (r.price / 100).toFixed(2), r.level, r.hit.level,
    r.others, r.eid, r.sellingTime, linkOf(r),
  ]))].join('\r\n');
}

function toHtml(rows, meta) {
  const money = v => '¥' + (v / 100).toLocaleString('zh-CN', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
  const tr = rows.map((r, i) => `
    <tr>
      <td>${i + 1}</td>
      <td><b>${r.area}-${r.server}</b></td>
      <td class="price">${money(r.price)}</td>
      <td>${r.level}</td>
      <td class="hit">${r.hit.name} <b>${r.hit.level ?? '-'}</b> 层${r.hit.pos >= 1 && r.hit.pos <= 4 ? '（已装备）' : ''}</td>
      <td class="small">${r.others || '-'}</td>
      <td class="small">${r.sellingTime}</td>
      <td><a href="${linkOf(r)}" target="_blank">打开藏宝阁</a></td>
    </tr>`).join('');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>${meta.title}</title>
<style>
  :root{--accent:#c8a86b;--bg:#12100e;--card:#1c1917;--line:#332c25;--text:#efe7db;--muted:#a2937f}
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--text);font:14px/1.6 "Microsoft YaHei",system-ui,sans-serif}
  header{padding:28px 32px 16px;border-bottom:1px solid var(--line)}
  h1{margin:0 0 8px;font-size:22px;font-weight:600;color:var(--accent)}
  .meta{color:var(--muted);font-size:13px}
  .meta b{color:var(--text)}
  main{padding:18px 32px 40px}
  table{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--line);border-radius:8px;overflow:hidden}
  th,td{padding:10px 12px;text-align:left;border-bottom:1px solid var(--line);vertical-align:top}
  th{background:#241f1a;color:var(--muted);font-weight:600;font-size:12.5px;letter-spacing:.4px;white-space:nowrap}
  tr:hover td{background:#231e19}
  .price{color:#ff9d5c;font-weight:600;white-space:nowrap}
  .hit{color:#ffd479;white-space:nowrap}
  .hit b{font-size:16px}
  .small{color:var(--muted);font-size:12.5px;max-width:420px}
  a{color:#7fb3ff;text-decoration:none}
  a:hover{text-decoration:underline}
  .empty{padding:40px;text-align:center;color:var(--muted)}
</style></head><body>
<header>
  <h1>${meta.title}</h1>
  <div class="meta">${meta.scope && meta.scope !== '全服' ? `区服范围 <b>${meta.scope}</b> · ` : '范围 <b>全服</b> · '}扫描角色 <b>${meta.scanned}</b> 个（搜索 ${meta.pages} 页）· 命中 <b>${rows.length}</b> 个 · 生成时间 ${meta.time}</div>
</header>
<main>
${rows.length ? `<table><thead><tr>
  <th>#</th><th>区服</th><th>价格</th><th>角色等级</th><th>${meta.fabaoName} 层数</th>
  <th>该角色其他法宝</th><th>上架</th><th>链接</th>
</tr></thead><tbody>${tr}</tbody></table>` : '<div class="empty">没有符合条件的角色</div>'}
</main></body></html>`;
}

/* ---------------- 主流程 ---------------- */
async function main() {
  const opts = parseArgs(process.argv);
  const log = (...a) => { if (!opts.quiet) console.log(...a); };
  if (opts.clearCache && fs.existsSync(CACHE_FILE)) fs.unlinkSync(CACHE_FILE);

  // ---- 区服范围 ----
  let scopeLabel = '全服', serverParam = '', allowSids = null;
  const needServers = (opts.area && opts.area.length) || (opts.server && opts.server.length)
    || opts.areaId.length || opts.serverId.length || opts.listAreas || opts.listServers;

  if (opts.listAreas || opts.listServers) {
    const sd = await loadServers({ refresh: opts.refreshServers, cdp: opts.cdp, log });
    if (opts.listAreas) {
      console.log(`共 ${sd.areas.length} 个大区（抓取时间 ${new Date(sd.fetchedAt).toLocaleString('zh-CN')}）：`);
      console.log(sd.areas.map(a => `  ${String(a.id).padStart(4)}  ${a.name}（${a.servers.length} 服）`).join('\n'));
      return;
    }
    const areas = matchAreas(sd, opts.listServers);
    if (!areas.length) throw new Error(`找不到大区「${opts.listServers}」，可用 --list-areas 查看`);
    for (const a of areas) {
      console.log(`${a.name}（id ${a.id}，${a.servers.length} 服）：`);
      console.log(a.servers.map(s => `  ${String(s.id).padStart(5)}  ${s.name}`).join('\n'));
    }
    return;
  }

  if (needServers) {
    const sd = await loadServers({ refresh: opts.refreshServers, cdp: opts.cdp, log });
    const areaIds = new Set(opts.areaId);
    for (const kw of opts.area || []) {
      const hit = matchAreas(sd, kw);
      if (!hit.length) throw new Error(`找不到大区「${kw}」，用 --list-areas 看全部大区`);
      hit.forEach(a => areaIds.add(a.id));
    }
    const serverIds = new Set(opts.serverId);
    for (const kw of opts.server || []) {
      const hit = matchServers(sd, kw, [...areaIds]);
      if (!hit.length) throw new Error(`找不到服务器「${kw}」，用 --list-servers <大区> 看该区服务器`);
      hit.forEach(s => serverIds.add(s.id));
      if (hit.length > 1) log(`  「${kw}」匹配到 ${hit.length} 个服务器：${hit.map(h => h.areaName + '-' + h.name).join('、')}`);
    }
    if (!areaIds.size && !serverIds.size) throw new Error('区服条件没解析出任何服务器');
    const r = buildServerParam(sd, { areaIds: [...areaIds], serverIds: [...serverIds] });
    serverParam = r.serverParam; scopeLabel = r.label;
    allowSids = new Set(serverParam.split(','));
    log(`· 区服范围: ${scopeLabel}  [server_id ${serverParam.length > 60 ? serverParam.slice(0, 60) + '…' : serverParam}]`);
    // 区服模式：单区服的号量远小于全服，默认单排序即可扫全（排序越多越慢越易被限流）
    if (!opts.sweepExplicit) {
      opts.sweep = false;
      log('  （区服模式默认只扫一种排序；想更全可加 --sweep）');
    }
  }
  opts.serverParam = serverParam;
  opts.scopeLabel = scopeLabel;
  opts.allowSids = allowSids;

  const cfg = await loadFabaoConfig(DATA_DIR, { forceRefresh: opts.refreshConfig });
  const fabaoId = resolveFabaoId(cfg, opts.fabao);
  if (!fabaoId) throw new Error(`法宝配置里找不到「${opts.fabao}」，请用 --refresh-config 更新或换名称`);
  const fabaoName = cfg.fabao[fabaoId]?.name || cfg.lingbao[fabaoId]?.name || opts.fabao;
  log(`· 目标法宝: ${fabaoName} (iType ${fabaoId})，要求层数 ≥ ${opts.min}`);

  let rows, totalPages = 0, scannedPages = 0;
  if (opts.reportOnly) {
    rows = [...loadCache().values()];
    log(`· 使用缓存: ${rows.length} 个角色`);
    if (!rows.length) throw new Error('缓存为空，先跑一次扫描（去掉 --report-only）');
  } else {
    const detected = await detectPort(opts.cdp);
    if (!detected) throw new Error('找不到浏览器调试端口。请先在本机打开并登录藏宝阁页面，或用 --cdp <端口> 指定');
    log(`· 浏览器: ${detected.browser}  (CDP 端口 ${detected.port})`);
    const { send, close } = await attach(detected.port);
    try {
      let logged = await hasLoginState(send).catch(() => false);
      if (!logged) {
        log('· 当前页面无登录态，正在打开藏宝阁搜索页…');
        await gotoCbgSearchPage(send);
        logged = await hasLoginState(send).catch(() => false);
      }
      if (!logged) throw new Error('浏览器里没有登录藏宝阁，请先登录（否则搜索结果为空）');
      log('· 登录态 OK');

      const t0 = Date.now();
      try {
        const res = await scan(send, opts, p => {
          if (opts.quiet) return;
          const tail = p.retrying ? '，补抓失败页…' : (p.failed ? `，失败 ${p.failed} 页` : '');
          process.stdout.write(`\r  · 扫描[${p.order}] ${p.scannedPages}/${Math.min(opts.pages, p.totalPages)} 页，累计 ${p.characters} 个角色${tail}   `);
        });
        if (!opts.quiet) process.stdout.write('\n');
        rows = res.rows; totalPages = res.totalPages; scannedPages = Math.min(opts.toPage || opts.pages, totalPages);
        log(`· 扫描完成: 累计 ${rows.length} 个角色，耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
        if (res.failed && res.failed.length) {
          log(`⚠ 有 ${res.failed.length} 页始终抓取失败：${res.failed.map(f => f.page).join(',')}（可稍后重跑续扫，缓存会自动累积）`);
        }
      } catch (e) {
        const cached = [...loadCache().values()];
        if (!cached.length) throw e;
        if (!opts.quiet) process.stdout.write('\n');
        log(`⚠ 本次扫描中断：${e.message}`);
        log(`  已改用缓存（${cached.length} 个角色）继续出报告，报告只反映已有数据。`);
        rows = cached;
        scannedPages = 0;
      }
    } finally {
      close();
    }
  }

  // 只保留本次区服范围内的角色（缓存可能混有之前全服扫描的数据）
  if (allowSids) {
    const before = rows.length;
    rows = rows.filter(r => allowSids.has(String(r.serverid)));
    if (before !== rows.length) log(`· 按区服筛选缓存: ${before} → ${rows.length} 个角色`);
  }

  // 解析 + 过滤
  const hits = [];
  for (const r of rows) {
    const fabaos = parseFabaos(r.fabaoBlock, cfg);
    const hitItems = fabaos.filter(f => f.type === fabaoId && f.level != null && f.level >= opts.min && (opts.max == null || f.level <= opts.max));
    if (!hitItems.length) continue;
    const hit = hitItems.sort((a, b) => b.level - a.level)[0];
    if (opts.minLevel != null && (r.level || 0) < opts.minLevel) continue;
    if (opts.maxLevel != null && (r.level || 0) > opts.maxLevel) continue;
    if (opts.maxPrice != null && r.price / 100 > opts.maxPrice) continue;
    if (opts.minPrice != null && r.price / 100 < opts.minPrice) continue;
    const others = fabaos.filter(f => f !== hit && f.name !== fabaoName)
      .sort((a, b) => (b.level || 0) - (a.level || 0)).slice(0, 6)
      .map(f => `${f.name}${f.level != null ? '(' + f.level + ')' : ''}`).join('、');
    hits.push({
      ...r, hit, others,
      sellingTime: fmtTime(r.selling_time),
    });
  }
  hits.sort((a, b) => b.hit.level - a.hit.level || a.price - b.price);

  // 输出
  fs.mkdirSync(opts.out, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const scopeTag = scopeLabel === '全服' ? '全服'
    : scopeLabel.replace(/[\\/:*?"<>|、，（）()\s]/g, '').slice(0, 24);
  const base = `cbg-${fabaoName}-min${opts.min}-${scopeTag}-${stamp}`;
  const csvPath = path.join(opts.out, base + '.csv');
  const htmlPath = path.join(opts.out, base + '.html');
  fs.writeFileSync(csvPath, '\ufeff' + toCsv(hits), 'utf8');
  fs.writeFileSync(htmlPath, toHtml(hits, {
    title: `藏宝阁 · ${scopeLabel === '全服' ? '' : scopeLabel + ' · '}${fabaoName} 境界 ≥ ${opts.min} 层`,
    scope: scopeLabel,
    fabaoName,
    scanned: rows.length, pages: scannedPages || Math.min(opts.pages, totalPages || opts.pages),
    time: new Date().toLocaleString('zh-CN'),
  }), 'utf8');

  // 只保留最近 5 组报告，避免 output 目录无限膨胀
  try {
    const olds = fs.readdirSync(opts.out).filter(f => /^cbg-.*\.(html|csv)$/.test(f)).sort();
    const keepFrom = base;
    const groups = [...new Set(olds.map(f => f.replace(/\.(html|csv)$/, '')))].sort();
    const keep = new Set(groups.slice(-5));
    for (const g of groups) {
      if (keep.has(g) || g === keepFrom) continue;
      for (const ext of ['.html', '.csv']) {
        const p = path.join(opts.out, g + ext);
        if (fs.existsSync(p)) fs.unlinkSync(p);
      }
    }
  } catch { /* 清理失败不影响主流程 */ }

  // 额外复制一份"最新报告.html"到工具根目录，双击即可打开（不用进 output 找）
  try {
    const latest = path.join(ROOT, '最新报告.html');
    fs.writeFileSync(latest, fs.readFileSync(htmlPath));
  } catch { /* 忽略 */ }

  console.log('');
  console.log(`命中 ${hits.length} 个角色：`);
  for (const h of hits) {
    console.log(`  ${h.area}-${h.server}  ¥${(h.price / 100).toFixed(0)}  ${h.level}级  ${fabaoName} ${h.hit.level}层${h.hit.pos >= 1 && h.hit.pos <= 4 ? '(已装备)' : ''}  ${linkOf(h)}`);
  }
  console.log('');
  console.log('报告 HTML:', htmlPath);
  console.log('报告 CSV :', csvPath);

  if (opts.open) {
    const ok = openInBrowser(htmlPath);
    console.log(ok
      ? '（已用浏览器打开报告）'
      : '（自动打开失败：没找到 Chrome/Edge，请手动把上面的 HTML 拖进浏览器窗口）');
  }
}

main().catch(e => { console.error('✗ ' + e.message); process.exit(1); });
