import { parentPort, workerData } from 'node:worker_threads';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const { sources, timeoutMs, port, npmCanonical = [], forceReload = false } = workerData || { sources: [], timeoutMs: 5000, port: 37921 };
const canonicalNames = new Set(Array.isArray(npmCanonical) ? npmCanonical : []);
const canonicalCache = new Map();
const CACHE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '.cache');
const CACHE_REVALIDATE_MS = 5 * 60 * 1000;
const cachedHits = new Set();
const cachedAt = new Map();

function sourceCachePath(url) {
  const hash = crypto.createHash('sha1').update('v2|' + String(url)).digest('hex').slice(0, 16);
  return path.join(CACHE_DIR, `${hash}.json`);
}

function readSourceCache(url) {
  try {
    const saved = JSON.parse(fs.readFileSync(sourceCachePath(url), 'utf8'));
    if (saved && Number.isFinite(saved.savedAt) && saved.data && Array.isArray(saved.data.plugins)) return saved;
  } catch {}
  return null;
}

function writeSourceCache(url, data) {
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    const target = sourceCachePath(url);
    const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(temp, JSON.stringify({ savedAt: Date.now(), url, data }));
    fs.renameSync(temp, target);
  } catch {}
}

const SOURCE_PROXIES = [
  'https://cdn.crashmc.com/',
  'https://gh-proxy.org/',
  'https://gh.monlor.com/',
  'https://gh-proxy.com/',
  'https://gh.llkk.cc/'
];

function expandSourceUrls(input) {
  const urls = new Set([input]);
  let direct = String(input || '').trim();
  for (let i = 0; i < 2; i++) {
    direct = direct.replace(/^https?:\/\/(?:cdn\.crashmc\.com|gh-proxy\.org|gh\.monlor\.com|gh-proxy\.com|gh\.llkk\.cc|ghproxy\.net|ghproxy\.com)\//i, '');
  }
  let raw = '';
  try {
    const parsed = new URL(direct);
    if (/^raw\.githubusercontent\.com$/i.test(parsed.hostname)) raw = parsed.href;
    if (/\.github\.io$/i.test(parsed.hostname)) {
      const parts = parsed.pathname.split('/').filter(Boolean);
      if (parts.length >= 2) {
        const user = parts.shift();
        const repo = parts.shift();
        const rest = parts.join('/');
        raw = `https://raw.githubusercontent.com/${user}/${repo}/main/${rest}`;
        urls.add(`https://api.github.com/repos/${user}/${repo}/contents/${rest}`);
        urls.add(`https://cdn.jsdelivr.net/gh/${user}/${repo}@main/${rest}`);
        urls.add(`https://cdn.jsdelivr.net/gh/${user}/${repo}@master/${rest}`);
      }
    }
    if (/^dsh\.works$/i.test(parsed.hostname) && parsed.pathname.includes('/market/index.json')) {
      raw = 'https://raw.githubusercontent.com/dshworks/awesome-dsh-plugins/main/docs/market/index.json';
    }
    if (/(^|\.)jsdelivr\.net$/i.test(parsed.hostname) && parsed.pathname.startsWith('/gh/')) {
      for (const host of ['cdn.jsdelivr.net', 'fastly.jsdelivr.net', 'gcore.jsdelivr.net', 'testingcf.jsdelivr.net']) {
        urls.add(`https://${host}${parsed.pathname}${parsed.search}`);
      }
      const match = parsed.pathname.match(/^\/gh\/([^/]+)\/([^/@]+)@([^/]+)\/(.+)$/);
      if (match) raw = `https://raw.githubusercontent.com/${match[1]}/${match[2]}/${match[3]}/${match[4]}`;
    }
    if (/(^|\.)jsdelivr\.net$/i.test(parsed.hostname) && parsed.pathname.startsWith('/npm/')) {
      const match = parsed.pathname.match(/^\/npm\/(@[^/]+\/[^/@]+|[^/@]+)(?:@([^/]+))?\/(.+)$/);
      if (match) {
        const pkg = match[1];
        const version = match[2];
        const rest = match[3];
        urls.add(`https://unpkg.com/${pkg}${version ? `@${version}` : ''}/${rest}`);
      }
    }
  } catch {}
  if (raw) {
    urls.add(raw);
    for (const proxy of SOURCE_PROXIES) urls.add(proxy + raw);
  }
  return [...urls];
}

async function fetchJson(url, overrideTimeout) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), overrideTimeout || timeoutMs);
  const candidates = expandSourceUrls(url);
  try {
    const attempts = candidates.map(async candidate => {
      const res = await fetch(candidate, {
        signal: ctrl.signal,
        redirect: 'follow',
        headers: { accept: 'application/json', 'user-agent': 'dsh-index-dedupe/1.6' }
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${candidate}`);
      let data = await res.json();
      if (data?.content && data?.encoding === 'base64') {
        try { data = JSON.parse(Buffer.from(String(data.content).replace(/\s+/g, ''), 'base64').toString('utf8')); } catch {}
      }
      if (!data || typeof data !== 'object' || !Array.isArray(data.plugins)) throw new Error(`Not an index: ${candidate}`);
      return data;
    });
    try {
      return await Promise.any(attempts);
    } catch (error) {
      throw new Error((error?.errors || []).map(item => item?.message || String(item)).join('; ') || String(error));
    }
  } finally {
    clearTimeout(timer);
    ctrl.abort();
  }
}

async function canonicalPlugin(plugin) {
  if (canonicalCache.has(plugin.name)) return canonicalCache.get(plugin.name);
  const pending = (async () => {
    try {
      const registry = `https://registry.npmjs.org/${plugin.name.replace('/', '%2F')}`;
      const data = await fetchJson(registry);
      const latest = data?.['dist-tags']?.latest;
      const manifest = data?.versions?.[latest];
      if (!manifest) return null;

      const p = { ...plugin };
      p.versions = [{
        version: latest,
        publishTimestamp: Number.isFinite(Date.parse(data?.time?.[latest]))
          ? Math.floor(Date.parse(data.time[latest]) / 1000)
          : plugin.versions?.[0]?.publishTimestamp || 0,
        source: { type: 'npm' },
        engines: plugin.versions?.find(v => v.version === latest)?.engines || plugin.versions?.[0]?.engines || {}
      }];

      const npmRepo = typeof manifest.repository === 'string'
        ? { url: manifest.repository }
        : manifest.repository;
      if (npmRepo && typeof npmRepo.url === 'string') {
        p.repository = { url: npmRepo.url.replace(/^git\+/, '').replace(/\.git$/, '') };
        if (typeof npmRepo.directory === 'string' && npmRepo.directory.trim()) {
          p.repository.directory = npmRepo.directory.replace(/^\/+|\/+$/g, '');
        }
      }
      if (typeof manifest.homepage === 'string' && manifest.homepage.trim()) p.homepage = manifest.homepage.trim();
      if (typeof manifest.description === 'string' && manifest.description.trim()) {
        const existing = toLocalized(plugin.description, plugin.name);
        p.description = { ...existing, en: manifest.description.trim() };
      }
      return p;
    } catch {
      return null;
    }
  })();
  canonicalCache.set(plugin.name, pending);
  return pending;
}

function normPkg(s) {
  if (!s || typeof s !== 'string') return '';
  let v = s.trim().toLowerCase();
  const at = v.lastIndexOf('@');
  if (at > 0) v = v.slice(0, at);
  return v;
}

function normRepo(s) {
  if (!s || typeof s !== 'string') return '';
  let v = s.trim().toLowerCase().replace(/^git\+/, '').replace(/\.git$/, '').replace(/\/+$/, '');
  const m = v.match(/github\.com[/:]([^/]+)\/([^/]+)/);
  return m ? `github:${m[1]}/${m[2]}` : v;
}

function localizedValues(val) {
  if (typeof val === 'string' && val.trim()) return { en: val.trim() };
  if (!val || typeof val !== 'object') return {};
  const out = {};
  for (const [key, text] of Object.entries(val)) {
    if (typeof text !== 'string' || !text.trim()) continue;
    const lang = key.toLowerCase().replace(/_/g, '-');
    if (!/^[a-z]{2,8}(?:-[a-z0-9]{1,8})*$/.test(lang)) continue;
    out[lang] = text.trim();
  }
  return out;
}

function toLocalized(val, fallback) {
  const source = localizedValues(val);
  const en = source.en || source['en-us'] || source['en-gb'];
  const zh = source.zh || source['zh-cn'] || source['zh-hans'] || source['zh-sg'] || source['zh-hant'] || source['zh-tw'];
  const out = { ...source };
  out.en = en || zh || fallback;
  if (zh) out.zh = zh;
  return out;
}

function mergeLocalized(first, second, fallback) {
  return toLocalized({ ...localizedValues(first), ...localizedValues(second) }, fallback);
}

function normalizeSortKeyId(id) {
  if (id === 'stars' || id === 'star' || id === 'github_stars') return 'github_stars';
  return id;
}

function buildCache(merged, categories, labels, sortKeys, port) {
  for (const p of merged) {
    const sk = p?.metadata?.sortKeys;
    if (sk && typeof sk === 'object') {
      for (const k of Object.keys(sk)) {
        if (!sortKeys[k]) sortKeys[k] = { title: { en: k, zh: k }, order: 'desc' };
      }
    }
  }

  const finalPlugins = [];
  const names = new Set();
  for (const p of merged) {
    if (names.has(p.name)) continue;
    names.add(p.name);

    const out = { ...p };
    const encoded = encodeURIComponent(p.name);
    out.detailsUrl = `http://127.0.0.1:${port}/detail/${encoded}?v=0`;
    out.icon = `http://127.0.0.1:${port}/icon/${encoded}?v=0`;

    if (out.metadata && typeof out.metadata === 'object') {
      out.metadata = { ...out.metadata };
      const cat = out.metadata.category;
      if (typeof cat === 'string' && cat && !categories[cat]) delete out.metadata.category;
      else if (typeof cat !== 'string') delete out.metadata.category;

      if (Array.isArray(out.metadata.labels)) {
        out.metadata.labels = out.metadata.labels.filter(lb => typeof lb === 'string' && labels[lb]);
      }

      if (out.metadata.sortKeys && typeof out.metadata.sortKeys === 'object') {
        const cleaned = {};
        for (const [k, v] of Object.entries(out.metadata.sortKeys)) {
          if (sortKeys[k]) cleaned[k] = v;
        }
        if (Object.keys(cleaned).length) out.metadata.sortKeys = cleaned;
        else delete out.metadata.sortKeys;
      }
    }
    finalPlugins.push(out);
  }

  const outCategories = {};
  for (const [id, v] of Object.entries(categories)) outCategories[id] = { ...v, title: toLocalized(v?.title, id) };
  const outLabels = {};
  for (const [id, v] of Object.entries(labels)) outLabels[id] = { ...v, title: toLocalized(v?.title, id) };
  const outSortKeys = {};
  for (const [id, v] of Object.entries(sortKeys)) {
    outSortKeys[id] = { ...v, title: toLocalized(v?.title, id), order: v?.order === 'asc' ? 'asc' : 'desc' };
  }

  return {
    format: 1,
    title: { en: 'Deduped Index', zh: '去重索引' },
    description: { en: 'Aggregated and deduplicated DSH plugin index', zh: '聚合去重后的 DSH 插件索引' },
    metadata: { categories: outCategories, labels: outLabels, sortKeys: outSortKeys },
    plugins: finalPlugins
  };
}

const sourceFetchers = [];
let activeSourceFetches = 0;
async function fetchSourceJson(url, overrideTimeout, force = false) {
  if (activeSourceFetches >= 4) {
    await new Promise(resolve => sourceFetchers.push(resolve));
  }
  activeSourceFetches++;
  try {
    if (force) {
      let fallback = null;
      try { fallback = readSourceCache(url); } catch {}
      try {
        const fresh = await fetchJson(url, overrideTimeout);
        writeSourceCache(url, fresh);
        cachedHits.delete(url);
        return fresh;
      } catch (err) {
        if (fallback?.data) {
          cachedHits.add(url);
          cachedAt.set(url, fallback.savedAt);
          return fallback.data;
        }
        throw err;
      }
    }
    const cached = readSourceCache(url);
    if (cached) {
      cachedHits.add(url);
      cachedAt.set(url, cached.savedAt);
      if (Date.now() - cached.savedAt > CACHE_REVALIDATE_MS) {
        fetchJson(url, overrideTimeout)
          .then(data => writeSourceCache(url, data))
          .catch(() => {});
      }
      return cached.data;
    }
    const data = await fetchJson(url, overrideTimeout);
    writeSourceCache(url, data);
    return data;
  } finally {
    activeSourceFetches--;
    const next = sourceFetchers.shift();
    if (next) next();
  }
}

(async () => {
  const merged = [];
  const seenPkg = new Map();
  const seenRepo = new Map();
  const categories = {};
  const labels = {};
  const sortKeys = {};
  const stats = {};
  let pending = sources.length;
  let sentPartial = false;

  if (sources.length === 0) {
    parentPort.postMessage({ cache: buildCache(merged, categories, labels, sortKeys, port), stats });
    return;
  }

  for (const src of sources) {
    const t0 = Date.now();
      const sourceTimeout = /dsh-plugin-catalog|dsh\.works/.test(src.url)
        ? Math.max(timeoutMs, 45000)
        : /github\.io|jsdelivr\.net/.test(src.url)
          ? Math.max(timeoutMs, 25000)
          : timeoutMs;
      fetchSourceJson(src.url, sourceTimeout, Boolean(forceReload))
      .then(async (data) => {
        const list = Array.isArray(data?.plugins) ? data.plugins : [];
        stats[src.name] = { ok: true, count: list.length, ms: Date.now() - t0, err: null, cached: cachedHits.has(src.url), cachedAt: cachedAt.get(src.url) || null };
        if (forceReload) parentPort.postMessage({ progress: true, stats });

        const upMeta = data?.metadata;
        if (upMeta && typeof upMeta === 'object') {
          for (const [id, v] of Object.entries(upMeta.categories || {})) {
            if (!categories[id]) categories[id] = v;
          }
          for (const [id, v] of Object.entries(upMeta.labels || {})) {
            if (!labels[id]) labels[id] = v;
          }
          for (const [id, v] of Object.entries(upMeta.sortKeys || {})) {
            const nid = normalizeSortKeyId(id);
            if (!sortKeys[nid]) sortKeys[nid] = v;
          }
        }

        for (const raw of list) {
          if (!raw || !raw.name || !Array.isArray(raw.versions) || raw.versions.length === 0) continue;
          let p = { ...raw };
          if (canonicalNames.has(p.name)) {
            const fixed = await canonicalPlugin(p);
            if (!fixed) continue;
            p = fixed;
          }
          if (typeof p.icon === 'string' && p.icon) p.iconSource = p.icon;
          p.title = toLocalized(p.title, p.name);
          p.description = toLocalized(p.description, p.name);

          if (p.metadata && typeof p.metadata === 'object') {
            p.metadata = { ...p.metadata };
            const cat = p.metadata.category;
            if (typeof cat !== 'string' || !cat) delete p.metadata.category;
            if (p.metadata.sortKeys && typeof p.metadata.sortKeys === 'object') {
              const normalized = {};
              for (const [k, v] of Object.entries(p.metadata.sortKeys)) {
                const nk = normalizeSortKeyId(k);
                if (typeof v === 'number' && Number.isFinite(v)) normalized[nk] = v;
                else if (v === null) normalized[nk] = v;
              }
              p.metadata.sortKeys = normalized;
            }
          }

          const pkg = normPkg(p.name);
          const repo = normRepo(p.repository?.url || p.repository || p.homepage || '');
          const previous = (pkg && seenPkg.get(pkg)) || (repo && seenRepo.get(repo));
          if (previous) {
            const prevTime = Math.max(0, ...(Array.isArray(previous.versions) ? previous.versions : []).map(v => Number(v?.publishTimestamp) || 0));
            const nextTime = Math.max(0, ...(Array.isArray(p.versions) ? p.versions : []).map(v => Number(v?.publishTimestamp) || 0));
            if (nextTime > prevTime) {
              const title = mergeLocalized(p.title, previous.title, p.name);
              const description = mergeLocalized(p.description, previous.description, p.name);
              const versions = [...(p.versions || [])].sort((a, b) => (Number(b?.publishTimestamp) || 0) - (Number(a?.publishTimestamp) || 0));
              const replacement = { ...previous, ...p, title, description, versions };
              const idx = merged.indexOf(previous);
              if (idx >= 0) merged[idx] = replacement;
              if (pkg) seenPkg.set(pkg, replacement);
              if (repo) seenRepo.set(repo, replacement);
              const pRepo = normRepo(p.repository?.url || p.repository || p.homepage || '');
              if (pRepo) seenRepo.set(pRepo, replacement);
            } else {
              previous.title = mergeLocalized(previous.title, p.title, previous.name);
              previous.description = mergeLocalized(previous.description, p.description, previous.name);
            }
            continue;
          }
          p.versions = [...(p.versions || [])].sort((a, b) => (Number(b?.publishTimestamp) || 0) - (Number(a?.publishTimestamp) || 0));
          merged.push(p);
          if (pkg) seenPkg.set(pkg, p);
          if (repo) seenRepo.set(repo, p);
        }

        if (!sentPartial && merged.length > 0 && !forceReload) {
          sentPartial = true;
          parentPort.postMessage({
            partial: true,
            cache: buildCache(merged, categories, labels, sortKeys, port),
            stats
          });
        }
      })
      .catch((err) => {
        stats[src.name] = { ok: false, count: 0, ms: Date.now() - t0, err: String(err?.message || err) };
        if (forceReload) parentPort.postMessage({ progress: true, stats });
      })
      .finally(() => {
        pending--;
        if (pending === 0) {
          parentPort.postMessage({
            cache: buildCache(merged, categories, labels, sortKeys, port),
            stats
          });
        }
      });
  }
})();
