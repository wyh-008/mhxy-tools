/**
 * 法宝名称配置：从藏宝阁静态配置 game_auto_config.js 抽取 fabao_info / lingbao_info，
 * 缓存到 data/fabao_config.json。用于把 desc 里的 iType 还原成法宝名称。
 */
import fs from 'node:fs';
import path from 'node:path';

const CFG_URL = 'https://cbg-xyq.res.netease.com/js/game_auto_config.js';

function extractObject(src, startIdx) {
  const i = src.indexOf('{', startIdx);
  if (i < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let p = i; p < src.length; p++) {
    const c = src[p];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return src.slice(i, p + 1); }
  }
  return null;
}

export async function loadFabaoConfig(dataDir, { forceRefresh = false } = {}) {
  const file = path.join(dataDir, 'fabao_config.json');
  if (!forceRefresh && fs.existsSync(file)) {
    const cached = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (cached && cached.fabao && Object.keys(cached.fabao).length) return cached;
  }
  const res = await fetch(CFG_URL, { headers: { 'user-agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error('下载藏宝阁法宝配置失败: HTTP ' + res.status);
  const buf = Buffer.from(await res.arrayBuffer());
  const text = new TextDecoder('gb18030').decode(buf);

  const out = { fabao: {}, lingbao: {}, fetchedAt: new Date().toISOString() };
  for (const [key, slot] of [['fabao_info', 'fabao'], ['lingbao_info', 'lingbao']]) {
    const idx = text.indexOf(`"${key}"`);
    if (idx < 0) continue;
    const raw = extractObject(text, idx);
    if (!raw) continue;
    const obj = JSON.parse(raw);
    const target = out[slot];
    for (const [id, v] of Object.entries(obj)) target[id] = { name: v.name || '', desc: v.desc || '' };
  }
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(out, null, 1), 'utf8');
  return out;
}

export function resolveFabaoId(cfg, nameOrId) {
  const s = String(nameOrId).trim();
  if (/^\d+$/.test(s)) return Number(s);
  for (const group of [cfg.fabao, cfg.lingbao]) {
    for (const [id, v] of Object.entries(group || {})) {
      if (v.name === s) return Number(id);
    }
  }
  for (const group of [cfg.fabao, cfg.lingbao]) {
    for (const [id, v] of Object.entries(group || {})) {
      if (v.name && v.name.includes(s)) return Number(id);
    }
  }
  return null;
}
