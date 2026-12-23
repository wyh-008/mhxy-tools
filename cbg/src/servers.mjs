/**
 * 区服映射（大区 area_id → 服务器列表）
 * 数据来源：藏宝阁「全服搜索」表单页的 #sel_area 与 #switchto_serverid 联动下拉。
 * 缓存到 data/servers.json，超过 7 天自动重抓（--refresh）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectPort, attach, evaluate, gotoCbgSearchPage } from './cdp.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
const SERVERS_FILE = path.join(DATA_DIR, 'servers.json');
const MAX_AGE_DAYS = 7;

function readCache() {
  try {
    const j = JSON.parse(fs.readFileSync(SERVERS_FILE, 'utf8'));
    const age = (Date.now() - new Date(j.fetchedAt).getTime()) / 86400000;
    if (j.areas?.length && age < MAX_AGE_DAYS) return j;
  } catch { /* ignore */ }
  return null;
}

/** 从浏览器抓全量区服映射 */
export async function fetchServers({ cdp = null, log = () => {} } = {}) {
  const p = await detectPort(cdp);
  if (!p) throw new Error('没找到带调试端口的浏览器（先启动 Chrome --remote-debugging-port=17312 并登录藏宝阁）');
  const s = await attach(p.port, { preferCbg: true });
  await gotoCbgSearchPage(s.send, p.port);
  log('  已打开藏宝阁全服搜索表单页');

  const areas = await evaluate(s.send, `(function(){
    var sel = document.getElementById('sel_area');
    if (!sel) return null;
    return Array.prototype.map.call(sel.options, function(o){ return { id: o.value, name: o.textContent.trim() }; })
      .filter(function(o){ return o.id; });
  })()`, { awaitPromise: false });
  if (!areas) throw new Error('表单页结构变了：找不到 #sel_area');
  log(`  共 ${areas.length} 个大区，逐个读取服务器列表…`);

  const out = [];
  for (const a of areas) {
    const servers = await evaluate(s.send, `(async function(){
      var sel = document.getElementById('sel_area');
      sel.value = ${JSON.stringify(a.id)};
      sel.dispatchEvent(new Event('change', {bubbles:true}));
      if (window.jQuery) { try { jQuery(sel).trigger('change'); } catch(e){} }
      var t0 = Date.now();
      while (Date.now() - t0 < 2500) {
        var s2 = document.getElementById('switchto_serverid');
        if (s2 && s2.options.length > 1) {
          return Array.prototype.map.call(s2.options, function(o){ return { id:o.value, name:o.textContent.trim() }; })
            .filter(function(o){ return o.id; });
        }
        await new Promise(function(r){ setTimeout(r, 120); });
      }
      var s3 = document.getElementById('switchto_serverid');
      return s3 ? Array.prototype.map.call(s3.options, function(o){ return { id:o.value, name:o.textContent.trim() }; }).filter(function(o){ return o.id; }) : [];
    })()`);
    out.push({ id: a.id, name: a.name, servers });
    log(`    ${a.name} → ${servers.length} 个服务器`);
  }
  s.close();

  const data = { fetchedAt: new Date().toISOString(), areas: out };
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(SERVERS_FILE, JSON.stringify(data, null, 1), 'utf8');
  return data;
}

/** 取映射（带缓存） */
export async function loadServers({ refresh = false, cdp = null, log = () => {} } = {}) {
  if (!refresh) {
    const c = readCache();
    if (c) return c;
  }
  log('  区服映射：首次/过期，正在从藏宝阁抓取（约 1~2 分钟，只需一次）');
  return fetchServers({ cdp, log });
}

/* ---------------- 名称 → id 解析 ---------------- */
const norm = s => String(s || '').replace(/[\s·、,，]/g, '').toLowerCase();

/** 解析大区（支持 "北京1区" / "北京一区" / "3" / 模糊包含） */
export function matchAreas(data, kw) {
  const k = norm(kw);
  if (!k) return [];
  const exact = data.areas.filter(a => norm(a.name) === k || a.id === k);
  if (exact.length) return exact;
  return data.areas.filter(a => norm(a.name).includes(k) || k.includes(norm(a.name)));
}

/** 解析服务器（返回 [{areaId, areaName, id, name}]） */
export function matchServers(data, kw, areaFilter = []) {
  const k = norm(kw);
  const pool = areaFilter.length ? data.areas.filter(a => areaFilter.some(f => f.id === a.id)) : data.areas;
  const rows = [];
  for (const a of pool) for (const sv of a.servers) rows.push({ areaId: a.id, areaName: a.name, id: sv.id, name: sv.name });
  if (!k) return rows;
  const exact = rows.filter(r => norm(r.name) === k || r.id === k);
  if (exact.length) return exact;
  return rows.filter(r => norm(r.name).includes(k));
}

/**
 * 把「区服条件」编译成 server_id 查询串
 * target: { areaIds:[], serverIds:[] }
 * 返回 { serverParam: '3,4,5' | '', label: '北京1区(全部13服)' }
 */
export function buildServerParam(data, { areaIds = [], serverIds = [] } = {}) {
  if (serverIds.length) {
    const names = matchServers(data, '', []).filter(r => serverIds.includes(r.id));
    const label = names.length && names.length <= 6
      ? names.map(n => `${n.areaName}-${n.name}`).join(', ')
      : `${serverIds.length} 个服务器`;
    return { serverParam: serverIds.join(','), label };
  }
  if (areaIds.length) {
    const areas = data.areas.filter(a => areaIds.includes(a.id));
    const ids = [];
    for (const a of areas) for (const sv of a.servers) if (!ids.includes(sv.id)) ids.push(sv.id);
    const label = areas.length === 1
      ? `${areas[0].name}（全部 ${areas[0].servers.length} 服）`
      : `${areas.map(a => a.name).join('、')}（共 ${ids.length} 服）`;
    return { serverParam: ids.join(','), label };
  }
  return { serverParam: '', label: '全服' };
}
