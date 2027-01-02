import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import Schema from '@deepseek-ai/schemastery';
import { buildDetailsEntry, buildIconEntry, pickLocalized, systemLanguage } from './detail.js';
import { installFetchFallback } from './network.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SYSTEM_LANGUAGE = systemLanguage();
const FILE_CONFIG = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')); } catch { return {}; }
})();
const DEFAULT_SOURCE_URLS = (Array.isArray(FILE_CONFIG.sources) ? FILE_CONFIG.sources : [])
  .map(source => typeof source === 'string' ? source : source?.url)
  .filter(url => typeof url === 'string' && url.trim());

export const name = 'dsh-index-dedupe';
export const reusable = true;

async function loadCompatibilityEvaluator() {
  const roots = new Set();
  if (process.env.DSH_INSTALL_DIR) roots.add(process.env.DSH_INSTALL_DIR);
  if (process.resourcesPath) {
    roots.add(path.join(process.resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'));
  }
  roots.add(path.join(path.dirname(process.execPath), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'));
  for (const arg of process.argv) {
    const match = String(arg).match(/^(.*app\.asar)[\\/]/);
    if (match) roots.add(path.join(match[1], 'dsh', 'node_modules', '@deepseek-ai', 'dsh'));
  }
  for (const installDir of roots) {
    try {
      const req = createRequire(path.join(installDir, 'package.json'));
      const mod = await import(pathToFileURL(req.resolve('@deepseek-ai/dsh-app-boot')).href);
      const runtimeVersion = mod.getDshRuntimeVersion();
      return (name, version) => mod.evaluatePluginCompatibility({
        name,
        version: version.version,
        ...(version.engines?.dsh ? { engines: { dsh: version.engines.dsh } } : {})
      }, {}, runtimeVersion);
    } catch {}
  }
  return null;
}

function loadConfig(userConfig = {}) {
  const fileCfg = FILE_CONFIG;
  const rawSources = userConfig.sources || fileCfg.sources || [];
  const seenSources = new Set();
  const sources = rawSources
    .map((s, i) => (typeof s === 'string' ? { name: `source-${i + 1}`, url: s } : s))
    .filter(s => {
      if (!s || !s.url || seenSources.has(s.url)) return false;
      seenSources.add(s.url);
      return true;
    });
  return {
    port: Number(userConfig.port || fileCfg.port || process.env.DSH_INDEX_PORT || 37921),
    timeoutMs: Number(userConfig.timeoutMs || fileCfg.timeoutMs || 8000),
    detailTimeoutMs: Number(userConfig.detailTimeoutMs || fileCfg.detailTimeoutMs || 12000),
    iconTimeoutMs: Number(userConfig.iconTimeoutMs || fileCfg.iconTimeoutMs || 12000),
    npmCanonical: (Array.isArray(userConfig.npmCanonical) ? userConfig.npmCanonical : fileCfg.npmCanonical || [])
      .filter(name => typeof name === 'string' && name.trim())
      .map(name => name.trim()),
    rawMirrors: (Array.isArray(userConfig.rawMirrors) ? userConfig.rawMirrors : fileCfg.rawMirrors || [])
      .filter(url => typeof url === 'string' && /^https:\/\//i.test(url)),
    autoFillDiscover: userConfig.autoFillDiscover ?? fileCfg.autoFillDiscover ?? true,
    sources
  };
}

export const Config = Schema.object({
  sources: Schema.array(Schema.string()).default(DEFAULT_SOURCE_URLS)
    .description({ zh: '要聚合的插件索引源 URL 列表', en: 'Plugin index source URLs to aggregate' }),
  autoFillDiscover: Schema.boolean().default(true)
    .description({ zh: '自动把本地索引地址添加到发现页（保留已有源）', en: 'Add the local index to Discover automatically, keeping existing sources' }),
  port: Schema.number().default(Number(FILE_CONFIG.port || 37921))
    .description({ zh: '本地 HTTP 服务端口', en: 'Local HTTP server port' }),
  timeoutMs: Schema.number().default(Number(FILE_CONFIG.timeoutMs || 15000)),
  detailTimeoutMs: Schema.number().default(Number(FILE_CONFIG.detailTimeoutMs || 12000)),
  iconTimeoutMs: Schema.number().default(Number(FILE_CONFIG.iconTimeoutMs || 12000)),
  npmCanonical: Schema.array(Schema.string()).default(Array.isArray(FILE_CONFIG.npmCanonical) ? FILE_CONFIG.npmCanonical : []),
  rawMirrors: Schema.array(Schema.string()).default(Array.isArray(FILE_CONFIG.rawMirrors) ? FILE_CONFIG.rawMirrors : [])
});

export function apply(ctx, userConfig = {}) {
  const cfg = loadConfig(userConfig);
  const log = ctx?.logger?.('dsh-index-dedupe') ?? console;
  const debugLog = line => {
    try { fs.appendFileSync(path.join(__dirname, 'debug-raw.log'), `${new Date().toISOString()} ${line}\n`); } catch {}
  };
  const compatibilityReady = loadCompatibilityEvaluator();

  async function decorateCompatibility(input) {
    try {
      const evaluate = await compatibilityReady;
      if (!evaluate || !Array.isArray(input?.plugins)) return input;
      input.metadata ??= {};
      input.metadata.labels ??= {};
      const warning = { title: { en: '🔴 Incompatible - cannot install', zh: '🔴 不兼容 · 无法安装' } };
      const ordered = { incompatible: warning };
      for (const [id, value] of Object.entries(input.metadata.labels)) {
        if (id !== 'incompatible') ordered[id] = value;
      }
      input.metadata.labels = ordered;
      for (const plugin of input.plugins) {
        const versions = Array.isArray(plugin.versions) ? plugin.versions : [];
        const incompatible = versions.length > 0 && versions.every(version => {
          try {
            return evaluate(plugin.name, version) !== undefined;
          } catch {
            return false;
          }
        });
        plugin.metadata ??= {};
        const labels = Array.isArray(plugin.metadata.labels)
          ? plugin.metadata.labels.filter(label => label !== 'incompatible')
          : [];
        if (incompatible) labels.push('incompatible');
        plugin.metadata.labels = labels;
      }
    } catch {}
    return input;
  }

  let cache = {
    format: 1,
    title: { en: 'Deduped Index', zh: '去重索引' },
    description: { en: 'Aggregated and deduplicated DSH plugin index', zh: '聚合去重后的 DSH 插件索引' },
    metadata: { categories: {}, labels: {}, sortKeys: {} },
    plugins: []
  };
  const DYNAMIC_FILE = path.join(__dirname, '.dynamic-plugins.json');
  let dynamicPlugins = [];
  function sanitizeDynamicPlugin(plugin) {
    if (!plugin || typeof plugin.name !== 'string' || !plugin.name.trim()) return null;
    const versions = [];
    for (const raw of Array.isArray(plugin.versions) ? plugin.versions : []) {
      if (!raw || !validSemver(raw.version)) continue;
      const source = raw.source;
      if (!source || typeof source !== 'object') continue;
      if (source.type === 'npm') {
        versions.push({
          version: raw.version,
          publishTimestamp: Number.isFinite(raw.publishTimestamp) ? Math.floor(raw.publishTimestamp) : Math.floor(Date.now() / 1000),
          source: { type: 'npm' },
          ...(validDshRange(raw.engines?.dsh) ? { engines: { dsh: raw.engines.dsh } } : {})
        });
      } else if (source.type === 'git' && /^[0-9a-f]{40}$/.test(String(source.commit || ''))) {
        versions.push({
          version: raw.version,
          publishTimestamp: Number.isFinite(raw.publishTimestamp) ? Math.floor(raw.publishTimestamp) : Math.floor(Date.now() / 1000),
          source: { type: 'git', url: source.url, commit: source.commit, ...(source.path ? { path: source.path } : {}) },
          ...(validDshRange(raw.engines?.dsh) ? { engines: { dsh: raw.engines.dsh } } : {})
        });
      }
    }
    if (!versions.length) return null;
    const normalizeText = (value, fallback) => {
      if (typeof value === 'string' && value.trim()) return { en: value.trim() };
      if (!value || typeof value !== 'object') return fallback;
      const out = {};
      for (const [lang, text] of Object.entries(value)) {
        if (typeof text !== 'string') continue;
        const key = String(lang).toLowerCase().replace(/_/g, '-');
        if (/^[a-z]{2,8}(?:-[a-z0-9]{1,8})*$/.test(key) && text.trim()) out[key] = text.trim();
      }
      if (!Object.keys(out).length) return fallback;
      if (!out.en) out.en = Object.values(out)[0];
      return out;
    };
    const title = normalizeText(plugin.title, { en: plugin.name });
    const description = normalizeText(plugin.description, undefined);
    const out = {
      name: plugin.name,
      title,
      ...(description ? { description } : {}),
      metadata: {},
      versions
    };
    if (typeof plugin.homepage === 'string' && /^https?:\/\//i.test(plugin.homepage)) out.homepage = plugin.homepage;
    const repoUrl = typeof plugin.repository === 'string' ? plugin.repository : plugin.repository?.url;
    if (typeof repoUrl === 'string' && /^https?:\/\//i.test(repoUrl)) out.repository = { url: repoUrl };
    const encoded = encodeURIComponent(plugin.name);
    out.detailsUrl = `http://127.0.0.1:${cfg.port}/detail/${encoded}?v=0`;
    out.icon = `http://127.0.0.1:${cfg.port}/icon/${encoded}?v=0`;
    return out;
  }
  try {
    const saved = JSON.parse(fs.readFileSync(DYNAMIC_FILE, 'utf8'));
    if (Array.isArray(saved)) dynamicPlugins = saved.map(sanitizeDynamicPlugin).filter(Boolean);
  } catch {}
  function saveDynamicPlugins() {
    try { fs.writeFileSync(DYNAMIC_FILE, JSON.stringify(dynamicPlugins)); } catch {}
  }
  function mergeDynamicPlugins() {
    for (const raw of dynamicPlugins) {
      const plugin = sanitizeDynamicPlugin(raw);
      if (!plugin) continue;
      const encoded = encodeURIComponent(plugin.name);
      plugin.detailsUrl = `http://127.0.0.1:${localPort || cfg.port}/detail/${encoded}?v=0`;
      plugin.icon = `/icon/${encoded}?v=0`;
      const existing = cache.plugins.find(item => item.name === plugin.name);
      if (existing) continue;
      cache.plugins.push(plugin);
    }
  }
  let lastUpdated = 0;
  let loadedOnce = false;
  let refreshing = null;
  const stats = {};
  const detailCache = new Map();

  function findPlugin(name) {
    return cache.plugins.find(p => p.name === name) || null;
  }

  async function getDetail(name, language = SYSTEM_LANGUAGE) {
    const lang = String(language || SYSTEM_LANGUAGE).trim().toLowerCase() || SYSTEM_LANGUAGE;
    const cacheKey = `${lang}:${name}`;
    if (detailCache.has(cacheKey)) {
      const entry = detailCache.get(cacheKey);
      if (entry && typeof entry.then === 'function') return entry;
      return entry;
    }
    const plugin = findPlugin(name);
    if (!plugin) return null;

    const promise = buildDetailsEntry(plugin, cfg.detailTimeoutMs, { includeIcon: false, language: lang }).then((res) => {
      if (res?.missing) detailCache.delete(cacheKey);
      else detailCache.set(cacheKey, res);
      return res;
    }).catch(() => {
      const fallback = {
        title: pickLocalized(plugin.title, lang, plugin.name),
        description: pickLocalized(plugin.description, lang, ''),
        readme: '',
        icon: null
      };
      detailCache.delete(cacheKey);
      return fallback;
    });
    detailCache.set(cacheKey, promise);
    return promise;
  }

  const iconCache = new Map();
  const iconInflight = new Map();
  const iconBatches = [];
  const ICON_BATCH_GAP = 1500;
  let lastIconRequestAt = 0;
  let activeIcons = 0;
  let activeIconJob = null;
  let detailActive = 0;
  let refreshHadPartial = false;
  let completedVersion = 0;
  let activeRefresh = null;

  function dropQueuedIcons() {
    for (const batch of iconBatches.splice(0)) {
      for (const job of batch.jobs) {
        job.cancelled = true;
        job.resolve({ icon: null, failed: false });
      }
    }
  }

  function enqueueIconJob(job) {
    const now = Date.now();
    if (job.urgent) {
      iconBatches.unshift({ jobs: [job] });
      lastIconRequestAt = now;
      return;
    }
    if (iconBatches.length && now - lastIconRequestAt <= ICON_BATCH_GAP) {
      iconBatches[0].jobs.push(job);
    } else {
      iconBatches.unshift({ jobs: [job] });
    }
    lastIconRequestAt = now;
  }

  function takeNextIconJob() {
    while (iconBatches.length > 0) {
      const batch = iconBatches[0];
      if (batch.jobs.length > 0) return batch.jobs.shift();
      iconBatches.shift();
    }
    return null;
  }

  function pumpIcons() {
    while (activeIcons < 2) {
      const job = takeNextIconJob();
      if (!job) break;
      if (detailActive > 0 && !job.urgent) {
        iconBatches[0]?.jobs.unshift(job);
        break;
      }
      activeIcons++;
      activeIconJob = job;
      Promise.resolve().then(job.run).catch(() => job.resolve({ icon: null, failed: true })).finally(() => {
        activeIcons--;
        if (activeIconJob === job) activeIconJob = null;
        pumpIcons();
      });
    }
  }

  function getIcon(name, urgent = false) {
    if (iconCache.has(name)) {
      const cached = iconCache.get(name);
      if (!cached.failed || Date.now() - (cached.at || 0) < 300000) return Promise.resolve(cached);
      iconCache.delete(name);
    }
    if (iconInflight.has(name)) return iconInflight.get(name);
    const plugin = findPlugin(name);
    if (!plugin) return Promise.resolve({ icon: null, failed: false });
    const queuedAt = Date.now();
    let job;
    const promise = new Promise((resolve) => {
      job = {
        queuedAt,
        cancelled: false,
        urgent,
        resolve,
        run: async () => {
          if (job.cancelled) {
            job.cancelled = true;
            resolve({ icon: null, failed: false });
            return;
          }
          try {
            const res = await buildIconEntry(plugin, cfg.iconTimeoutMs);
            const icon = res?.icon || null;
            resolve(job.cancelled ? { icon: null, failed: false } : { icon, failed: !icon });
          } catch {
            resolve(job.cancelled ? { icon: null, failed: false } : { icon: null, failed: true });
          }
        }
      };
      enqueueIconJob(job);
      pumpIcons();
    });
    const pending = promise.then(result => {
      if (result.failed) iconCache.set(name, { icon: null, failed: true, at: Date.now() });
      else if (result.icon) iconCache.set(name, { icon: result.icon, failed: false });
      if (iconInflight.get(name) === pending) iconInflight.delete(name);
      return result;
    });
    iconInflight.set(name, pending);
    return pending;
  }

  function prioritizeIcon(name) {
    const cached = iconCache.get(name);
    if (cached && !cached.failed) return;
    if (cached?.failed) iconCache.delete(name);
    void getIcon(name, true);
  }

  function doRefresh(force = false) {
    if (refreshing) return refreshing;
    if (force) {
      for (const key of Object.keys(stats)) delete stats[key];
    }
    activeRefresh = { force: Boolean(force), startedAt: Date.now(), done: 0, total: cfg.sources.length, error: null, running: true, finishedAt: 0 };
    refreshing = new Promise((resolve, reject) => {
      let worker;
      try {
        worker = new Worker(new URL('./worker.js', import.meta.url), {
          workerData: {
            sources: cfg.sources,
            timeoutMs: cfg.timeoutMs,
            port: cfg.port,
            npmCanonical: cfg.npmCanonical,
            forceReload: Boolean(force)
          }
        });
      } catch (err) {
        loadedOnce = true;
        reject(err);
        return;
      }

      let messageChain = Promise.resolve();
      worker.on('message', (msg) => {
        if (activeRefresh && msg?.stats) activeRefresh.done = Object.keys(msg.stats).length;
        if (msg?.progress && activeRefresh) {
          Object.assign(stats, msg.stats || {});
          activeRefresh.done = Object.keys(stats).length;
          return;
        }
        if (!msg?.cache) return;
        messageChain = messageChain.then(async () => {
          const decorated = await decorateCompatibility(msg.cache);
          if (msg.partial) {
            refreshHadPartial = true;
            const fresh = new Map(decorated.plugins.map(plugin => [plugin.name, plugin]));
            const ordered = [];
            const seen = new Set();
            for (const plugin of cache.plugins) {
              const next = fresh.get(plugin.name);
              ordered.push(next ? { ...plugin, ...next } : plugin);
              seen.add(plugin.name);
            }
            for (const plugin of decorated.plugins) {
              if (!seen.has(plugin.name)) ordered.push(plugin);
            }
            cache = { ...decorated, plugins: ordered };
            if (msg.stats) Object.assign(stats, msg.stats);
            lastUpdated = Date.now();
            loadedOnce = true;
            invalidateMarketCache();
            return;
          }
          const hadPartial = refreshHadPartial;
          if (hadPartial) {
            const fresh = new Map(decorated.plugins.map(plugin => [plugin.name, plugin]));
            const ordered = [];
            const seen = new Set();
            for (const plugin of cache.plugins) {
              const next = fresh.get(plugin.name);
              ordered.push(next ? { ...plugin, ...next } : plugin);
              seen.add(plugin.name);
            }
            for (const plugin of decorated.plugins) {
              if (!seen.has(plugin.name)) ordered.push(plugin);
            }
            cache = { ...decorated, plugins: ordered };
          } else {
            cache = decorated;
          }
          Object.assign(stats, msg.stats || {});
          lastUpdated = Date.now();
          loadedOnce = true;
          if (msg.partial) {
            activeRefresh.done = Object.keys(msg.stats || {}).length;
            return;
          }
          if (hadPartial || activeRefresh?.force) {
            refreshHadPartial = false;
            completedVersion = Date.now();
            invalidateMarketCache();
          }
          activeRefresh.running = false;
          activeRefresh.finishedAt = Date.now();
          activeRefresh.done = Object.keys(msg.stats || {}).length;
          log.info?.(`dedupe refresh: ${cache.plugins.length} plugins`);
          resolve(cache);
        });
      });

      worker.on('error', (err) => {
        loadedOnce = true;
        if (activeRefresh) { activeRefresh.error = String(err?.message || err); activeRefresh.running = false; activeRefresh.finishedAt = Date.now(); }
        log.warn?.(`worker refresh failed: ${err}`);
        reject(err);
      });

      worker.on('exit', (code) => {
        if (code !== 0) {
          loadedOnce = true;
          if (activeRefresh) { activeRefresh.error = `worker exited with code ${code}`; activeRefresh.running = false; activeRefresh.finishedAt = Date.now(); }
          reject(new Error(`worker exited with code ${code}`));
        }
      });
    }).finally(() => {
      refreshing = null;
    });

    return refreshing;
  }

  let localPort = 0;
  let marketRef = null;
  let autoFillAttempts = 0;
  async function autoFillDiscoverSource() {
    if (!cfg.autoFillDiscover || !marketRef || !localPort || autoFillAttempts >= 12) return;
    if (typeof marketRef.listIndexes !== 'function' || typeof marketRef.setIndexes !== 'function') return;
    const target = `http://127.0.0.1:${localPort}/index.json`;
    try {
      const listed = marketRef.listIndexes() || [];
      const urls = listed.map(item => typeof item === 'string' ? item : item?.url).filter(Boolean);
      const isOwnLocal = value => {
        try {
          const parsed = new URL(value);
          const port = Number(parsed.port);
          return /^(127\.0\.0\.1|localhost)$/.test(parsed.hostname) && parsed.pathname === '/index.json' && port >= cfg.port && port <= cfg.port + 20;
        } catch {
          return false;
        }
      };
      const others = urls.filter(url => !isOwnLocal(url));
      const next = [...others, target];
      if (urls.length === next.length && urls.every((url, index) => url === next[index])) {
        autoFillAttempts = 12;
        return;
      }
      await marketRef.setIndexes(next);
      autoFillAttempts = 12;
      debugLog(`DISCOVER_FILLED ${target}`);
    } catch (error) {
      autoFillAttempts++;
      debugLog(`DISCOVER_FILL_RETRY ${autoFillAttempts} ${String(error?.message || error)}`);
      if (autoFillAttempts < 12) setTimeout(() => autoFillDiscoverSource().catch(() => {}), 2000);
    }
  }
  function invalidateMarketCache() {
    try {
      if (marketRef?.cache instanceof Map) {
        marketRef.cache.clear();
      }
      if (marketRef?.errors instanceof Map) marketRef.errors.clear();
      let emitted = false;
      try {
        marketRef?.ctx?.emit?.('plugin-market/changed');
        marketRef?.ctx?.emit?.('plugin-manager/changed');
        emitted = true;
      } catch {}
      if (!emitted) {
        ctx.emit?.('plugin-market/changed');
        ctx.emit?.('plugin-manager/changed');
      }
    } catch {}
  }
  async function fetchSearchJson(url, timeout = 9000, headers = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const response = await fetch(url, {
        signal: controller.signal,
        headers: { accept: 'application/json', 'user-agent': 'dsh-index-dedupe', ...headers }
      });
      if (!response.ok) return null;
      return await response.json();
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  function validSemver(v) {
    return typeof v === 'string' && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(v);
  }
  function validDshRange(range) {
    return typeof range === 'string'
      && range.length > 0 && range.length <= 120
      && /^[0-9A-Za-z.\-+<>=~^|*\s]+$/.test(range)
      && /\d+\.\d+\.\d+/.test(range);
  }
  function makeSearchPlugin({ name, title, description, repoUrl, homepage, version, publishTimestamp, source, engines }) {
    const encoded = encodeURIComponent(name);
    const ver = validSemver(version) ? version : '0.0.0';
    const ts = Number.isFinite(publishTimestamp) && publishTimestamp > 0
      ? Math.floor(publishTimestamp)
      : Math.floor(Date.now() / 1000);
    const plugin = {
      name,
      title: { en: title || name },
      description: { en: description || '' },
      metadata: {},
      versions: [{
        version: ver,
        publishTimestamp: ts,
        source,
        ...(validDshRange(engines?.dsh) ? { engines: { dsh: engines.dsh } } : {})
      }],
      detailsUrl: `http://127.0.0.1:${localPort}/detail/${encoded}?v=0`,
      icon: `http://127.0.0.1:${localPort}/icon/${encoded}?v=0`
    };
    const home = String(homepage || repoUrl || '');
    if (/^https?:\/\//i.test(home)) plugin.homepage = home;
    if (repoUrl && /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+$/i.test(repoUrl)) plugin.repository = { url: repoUrl };
    return plugin;
  }
  function hasDshManifest(manifest) {
    const dsh = manifest?.dsh;
    if (!dsh || typeof dsh !== 'object') return false;
    return Boolean(dsh.bundle || dsh.patch || dsh.client || dsh.web || dsh.platform || dsh.profile);
  }
  function pluginFromNpmManifest(manifest, published) {
    const rawRepo = typeof manifest.repository === 'string' ? manifest.repository : manifest.repository?.url;
    const repoUrl = rawRepo ? rawRepo.replace(/^git\+/, '').replace(/\.git$/, '') : undefined;
    return makeSearchPlugin({
      name: manifest.name,
      title: manifest.name,
      description: manifest.description,
      repoUrl,
      homepage: manifest.homepage,
      version: manifest.version,
      publishTimestamp: Number.isFinite(published) ? Math.floor(published) : undefined,
      source: { type: 'npm' },
      engines: manifest.engines
    });
  }
  const searchCache = new Map();
  async function fetchHtmlJson(url, timeout = 8000, accept = 'application/vnd.github+json') {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const response = await fetch(url, {
        signal: controller.signal,
        headers: { accept, 'user-agent': 'dsh-index-dedupe' }
      });
      if (!response.ok) return null;
      return await response.json();
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  async function fetchRawPackage(fullName, branch, timeout = 7000) {
    const b = branch || 'main';
    return await fetchSearchJson(
      `https://raw.githubusercontent.com/${fullName}/${b}/package.json`,
      timeout
    );
  }
  async function exactNpmPlugin(query) {
    const wanted = query.toLowerCase();
    const full = await fetchSearchJson(`https://registry.npmjs.org/${encodeURIComponent(query)}`, 9000);
    const latest = full?.['dist-tags']?.latest;
    const manifest = full?.versions?.[latest];
    if (!manifest || String(manifest.name || '').toLowerCase() !== wanted) return null;
    if (!hasDshManifest(manifest)) return null;
    const published = Date.parse(full?.time?.[latest] || '');
    return pluginFromNpmManifest(manifest, Number.isFinite(published) ? Math.floor(published / 1000) : undefined);
  }
  async function exactGithubPlugins(query) {
    const wanted = query.toLowerCase();
    const repoResults = await Promise.all([
      (async () => {
        try {
          const item = await fetchHtmlJson(`https://api.github.com/repos/${encodeURIComponent(query)}`, 7000);
          if (item && item.name && String(item.full_name || '').toLowerCase() === wanted) return item;
        } catch {}
        return null;
      })(),
      (async () => {
        try {
          const repos = await fetchHtmlJson(
            `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}+in:name&per_page=10`,
            8000
          );
          return (Array.isArray(repos?.items) ? repos.items : []).find(item => {
            const repoName = String(item.name || '').toLowerCase();
            const fullName = String(item.full_name || '').toLowerCase();
            return repoName === wanted || fullName === wanted;
          }) || null;
        } catch {
          return null;
        }
      })()
    ]);
    const items = [];
    for (const item of repoResults) {
      if (!item || items.some(x => x.full_name === item.full_name)) continue;
      items.push(item);
    }
    const directResults = await Promise.all(items.slice(0, 3).map(async item => {
      try {
        const pkg = await fetchRawPackage(item.full_name, item.default_branch || 'main', 5000);
        if (!pkg || !hasDshManifest(pkg)) return null;
        return { item, pkg };
      } catch {
        return null;
      }
    }));
    const direct = directResults.filter(Boolean);
    // Keep old behavior: only plugins whose package.json name matches exactly.
    const verified = direct.filter(entry => String(entry.pkg.name || '').toLowerCase() === wanted).slice(0, 2);
    const results = [];
    await Promise.all(verified.map(async ({ item, pkg }) => {
      try {
        const pkgName = String(pkg.name);
        const npmFull = await fetchSearchJson(`https://registry.npmjs.org/${encodeURIComponent(pkgName)}`, 6000);
        const latest = npmFull?.['dist-tags']?.latest;
        if (latest && npmFull?.versions?.[latest] && hasDshManifest(npmFull.versions[latest])) {
          const published = Date.parse(npmFull?.time?.[latest] || '');
          const plugin = pluginFromNpmManifest(npmFull.versions[latest], Number.isFinite(published) ? Math.floor(published / 1000) : undefined);
          if (plugin) { results.push(plugin); return; }
        }
      } catch {}
      try {
        const branch = item.default_branch || 'main';
        const commit = await fetchHtmlJson(
          `https://api.github.com/repos/${item.full_name}/commits/${encodeURIComponent(branch)}`,
          6000
        );
        const sha = String(commit?.sha || '').toLowerCase();
        const pkgName = String(pkg.name);
        if (!/^[0-9a-f]{40}$/.test(sha)) return;
        const pushed = Date.parse(item.pushed_at || '');
        const plugin = makeSearchPlugin({
          name: pkgName,
          title: item.full_name,
          description: pkg.description,
          repoUrl: /^https:\/\/github\.com\/[^/]+\/[^/]+$/.test(item.html_url || '') ? item.html_url : `https://github.com/${item.full_name}`,
          homepage: pkg.homepage || item.html_url,
          version: validSemver(pkg.version) ? pkg.version : '0.0.0',
          publishTimestamp: Number.isFinite(pushed) ? Math.floor(pushed / 1000) : undefined,
          source: { type: 'git', url: `https://github.com/${item.full_name}`, commit: sha },
          engines: pkg.engines
        });
        if (plugin) results.push(plugin);
      } catch {}
    }));
    return results;
  }
  async function searchExactPlugins(query) {
    const key = String(query || '').toLowerCase();
    const cached = searchCache.get(key);
    if (cached && Date.now() - cached.at < 5 * 60 * 1000) return cached.plugins;
    const npmPlugin = await exactNpmPlugin(query);
    if (npmPlugin) {
      searchCache.set(key, { at: Date.now(), plugins: [npmPlugin] });
      return [npmPlugin];
    }
    const githubPlugins = await exactGithubPlugins(query);
    const found = [];
    const seen = new Set();
    for (const plugin of [npmPlugin, ...githubPlugins]) {
      if (!plugin?.name) continue;
      const id = plugin.name.toLowerCase();
      if (seen.has(id)) continue;
      seen.add(id);
      found.push(plugin);
    }
    if (found.length) searchCache.set(key, { at: Date.now(), plugins: found });
    return found;
  }
  function resolveRawToLocal(rawUrl) {
    if (!localPort) return null;
    debugLog(`RESOLVE ${rawUrl}`);
    let raw;
    try { raw = new URL(rawUrl); } catch { return null; }
    if (raw.hostname !== 'raw.githubusercontent.com') return null;
    const parts = raw.pathname.split('/').filter(Boolean).map(part => {
      try { return decodeURIComponent(part); } catch { return part; }
    });
    if (parts.length < 4) return null;
    const [owner, repo, , ...rest] = parts;
    const rel = rest.join('/');
    const repoKey = `${owner}/${repo}`.toLowerCase();
    let plugin = null;
    for (const p of cache.plugins) {
      const repoUrl = p.repository?.url || p.repository || p.homepage || '';
      const match = String(repoUrl).match(/github\.com[/:]([^/]+)\/([^/#?\s]+)/i);
      if (!match || `${match[1]}/${match[2].replace(/\.git$/i, '')}`.toLowerCase() !== repoKey) continue;
      const dir = String(p.repository?.directory || p.versions?.[0]?.source?.path || '').replace(/^\/+|\/+$/g, '');
      if (!dir || rel.startsWith(`${dir}/`)) { plugin = p; break; }
      if (!plugin) plugin = p;
    }
    if (!plugin) return null;
    if (/(?:^|\/)readme(?:\.md|\.markdown)?$/i.test(rel)) {
      const localUrl = `http://127.0.0.1:${localPort}/detail/${encodeURIComponent(plugin.name)}?lang=${encodeURIComponent(SYSTEM_LANGUAGE)}`;
      debugLog(`LOCAL ${plugin.name}`);
      return localUrl;
    }
    if (/(?:^|\/)locale\/[^/]+\.json$/i.test(rel)) {
      return `http://127.0.0.1:${localPort}/__missing`;
    }
    return null;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-store');

    if (url.pathname === '/__missing') {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }

    if (url.pathname === '/__ctx') {
      const info = { keys: Object.keys(ctx), proto: Object.getOwnPropertyNames(Object.getPrototypeOf(ctx)) };
      for (const name of ['get', 'inject', 'pluginMarket', 'plugin', 'root']) {
        try {
          const value = ctx[name];
          info[name] = typeof value === 'function' ? 'function' : value ? Object.keys(value) : null;
        } catch (error) {
          info[name] = `error: ${String(error)}`;
        }
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(info, null, 2));
      return;
    }

    if (url.pathname === '/__test-market') {
      try {
        const started = Date.now();
        const result = await marketRef.readEntryDetail(
          'http://127.0.0.1:37934/index.json',
          'dsh-plugin-reasonix',
          '2.61.0',
          'zh-CN'
        );
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          ms: Date.now() - started,
          status: result?.status,
          origin: result?.origin,
          length: result?.markdown?.length || 0,
          head: result?.markdown?.slice(0, 80) || ''
        }));
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: String(error?.message || error) }));
      }
      return;
    }

    if (url.pathname === '/__update') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ version: completedVersion }));
      return;
    }

    if (url.pathname === '/__invalidate') {
      try {
        if (marketRef?.cache instanceof Map) {
          for (const key of [...marketRef.cache.keys()]) {
            const text = String(key);
            if (localPort && (text.includes(`:${localPort}/`) || text.includes(`:${cfg.port}/`))) {
              marketRef.cache.delete(key);
            }
          }
        }
        ctx.emit?.('plugin-market/changed');
      } catch {}
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end('{"ok":true}');
      return;
    }

    if (url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, port: cfg.port, loadedOnce, updatedAt: lastUpdated || null }));
      return;
    }

    if (url.pathname === '/stats') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        loadedOnce,
        updatedAt: lastUpdated ? new Date(lastUpdated).toISOString() : null,
        deduped: cache.plugins.length,
        sortKeys: Object.keys(cache.metadata?.sortKeys || {}),
        sources: stats
      }, null, 2));
      return;
    }

    if (url.pathname === '/sources') {
      const sources = cfg.sources.map(source => {
        const status = stats[source.name];
        return {
          name: source.name,
          url: source.url,
          status: status ? (status.ok ? 'loaded' : 'failed') : 'pending',
          count: status?.count ?? 0,
          ms: status?.ms ?? null,
          err: status?.err ?? null,
          cached: status?.cached === true,
          cachedAt: status?.cachedAt ?? null
        };
      });
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        loadedOnce,
        updatedAt: lastUpdated ? new Date(lastUpdated).toISOString() : null,
        total: cache.plugins.length,
        refreshing: activeRefresh && activeRefresh.running
          ? { force: activeRefresh.force, done: activeRefresh.done, total: activeRefresh.total, startedAt: activeRefresh.startedAt }
          : null,
        lastRefresh: activeRefresh ? { force: activeRefresh.force, done: activeRefresh.done, total: activeRefresh.total, error: activeRefresh.error, finishedAt: activeRefresh.finishedAt || null } : null,
        sources
      }));
      return;
    }

    if (url.pathname === '/refresh') {
      try {
        await doRefresh();
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          ok: true,
          updatedAt: lastUpdated ? new Date(lastUpdated).toISOString() : null,
          deduped: cache.plugins.length
        }));
      } catch (err) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: String(err?.message || err) }));
      }
      return;
    }

    if (url.pathname === '/reload' && req.method === 'POST') {
      let started = false;
      if (!refreshing) {
        started = true;
        doRefresh(true).catch((err) => { log.warn?.(`forced reload failed: ${err}`); });
      } else {
        const current = refreshing;
        current.finally(() => {
          if (!refreshing) doRefresh(true).catch((err) => { log.warn?.(`forced reload failed: ${err}`); });
        }).catch(() => {});
      }
      res.writeHead(202, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, started, refreshing: true }));
      return;
    }

    if (url.pathname.startsWith('/detail/')) {
      const name = decodeURIComponent(url.pathname.slice('/detail/'.length));
      const language = url.searchParams.get('lang')
        || url.searchParams.get('language')
        || req.headers['accept-language']?.split(',')[0]?.split(';')[0]?.trim()
        || SYSTEM_LANGUAGE;
      debugLog(`DETAIL ${name}`);
      dropQueuedIcons();
      detailActive++;
      prioritizeIcon(name);
      try {
        const detail = await getDetail(name, language);
        if (!detail) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('未找到插件');
          return;
        }
        const title = pickLocalized(detail.title, language, name);
        const description = pickLocalized(detail.description, language, '');
        const md = detail.readme || `# ${title}\n\n${description}`;
        res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8' });
        res.end(md);
      } catch (err) {
        res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8' });
        res.end(`# ${name}\n\n${String(err?.message || err)}`);
      } finally {
        detailActive--;
        pumpIcons();
      }
      return;
    }

    if (url.pathname.startsWith('/icon/')) {
      const name = decodeURIComponent(url.pathname.slice('/icon/'.length));
      try {
        const result = await getIcon(name);
        const icon = result?.icon;
        if (typeof icon === 'string' && icon.startsWith('data:')) {
          const [meta, b64] = icon.split(',');
          const mime = meta.match(/data:([^;]+)/)?.[1] || 'image/png';
          res.writeHead(200, { 'content-type': mime, 'cache-control': 'public, max-age=3600' });
          res.end(Buffer.from(b64, 'base64'));
          return;
        }
        res.writeHead(404, {
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': 'no-store'
        });
        res.end('no icon');
      } catch {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        res.end('no icon');
      }
      return;
    }

    if (url.pathname === '/search') {
      const query = String(url.searchParams.get('q') || '').trim();
      if (!query || query.length > 80) {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'invalid query' }));
        return;
      }
      try {
        mergeDynamicPlugins();
        const candidates = await searchExactPlugins(query);
        const addedPlugins = [];
        for (const plugin of candidates) {
          const exists = cache.plugins.some(item =>
            String(item.name || '').toLowerCase() === String(plugin.name || '').toLowerCase()
          );
          if (exists) continue;
          cache.plugins.push(plugin);
          dynamicPlugins.push(plugin);
          addedPlugins.push(plugin);
        }
        if (!addedPlugins.length) {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, added: false, plugins: [] }));
          return;
        }
        saveDynamicPlugins();
        invalidateMarketCache();
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, added: true, plugins: addedPlugins }));
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: String(error?.message || error) }));
      }
      return;
    }

    if (url.pathname === '/index.json') {
      mergeDynamicPlugins();
      if (url.searchParams.get('refresh') === '1') {
        try { await doRefresh(); } catch {}
      } else if (cache.plugins.length === 0 && refreshing) {
        await Promise.race([
          refreshing.catch(() => {}),
          new Promise(r => setTimeout(r, 800))
        ]);
      }
      const activePort = localPort || cfg.port;
      const outCache = {
        ...cache,
        plugins: cache.plugins.map(plugin => {
          const out = { ...plugin };
          if (typeof out.icon === 'string') {
            const localIcon = out.icon.match(/^https?:\/\/(?:127\.0\.0\.1|localhost):\d+(\/.+)$/i);
            if (localIcon) out.icon = localIcon[1];
          }
          if (typeof out.detailsUrl === 'string' && /^http:\/\/(?:127\.0\.0\.1|localhost):\d+\//i.test(out.detailsUrl)) {
            out.detailsUrl = out.detailsUrl.replace(/^http:\/\/(?:127\.0\.0\.1|localhost):\d+\//i, `http://127.0.0.1:${activePort}/`);
          }
          return out;
        })
      };
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(outCache));
      return;
    }

    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });

  let port = cfg.port;
  let fetchGuard = null;
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE' && port < cfg.port + 20) {
      port += 1;
      log.warn?.(`port ${cfg.port} busy, trying ${port}`);
      server.listen(port, '127.0.0.1');
    } else {
      log.error?.(err);
    }
  });

  setImmediate(() => {
    server.listen(port, '127.0.0.1', () => {
      const actual = server.address()?.port || port;
      localPort = actual;
      log.info?.(`dedupe index: http://127.0.0.1:${actual}/index.json`);
      fetchGuard = installFetchFallback({
        configuredPort: cfg.port,
        rawMirrors: cfg.rawMirrors,
        resolveRaw: resolveRawToLocal,
        onRaw: rawUrl => debugLog(`RAW ${rawUrl}`)
      });
      fetchGuard.setActualPort(actual);
      setTimeout(() => autoFillDiscoverSource().catch(() => {}), 300);
      doRefresh().catch(err => {
        loadedOnce = true;
        log.warn?.(`initial refresh failed: ${err}`);
      });
    });
  });

  // Make DSH's Discover page read details from this local cache first.
  ctx.inject(['pluginMarket'], (scope) => {
    try {
      const market = scope.pluginMarket;
      marketRef = market;
      if (market?.readEntryDetail && !market.readEntryDetail.__dedupeLocal) {
        const original = market.readEntryDetail.bind(market);
        const wrapped = async function (url, name, version, language, options) {
          try {
            if (findPlugin(name)) {
              debugLog(`MARKET_LOCAL ${name}`);
              dropQueuedIcons();
              prioritizeIcon(name);
              const detail = await getDetail(name, language || SYSTEM_LANGUAGE);
              if (detail?.readme) {
                await Promise.race([
                  getIcon(name),
                  new Promise(resolve => setTimeout(resolve, 4000))
                ]);
                return {
                  status: 'found',
                  origin: 'readme',
                  markdown: detail.readme,
                  document: `dedupe:${name}`
                };
              }
            }
          } catch {}
          debugLog(`MARKET_ORIGINAL ${name}`);
          return original(url, name, version, language, options);
        };
        wrapped.__dedupeLocal = true;
        market.readEntryDetail = wrapped;
        debugLog('MARKET_PATCHED');
      }
      setTimeout(() => autoFillDiscoverSource().catch(() => {}), 300);
    } catch (error) {
      debugLog(`MARKET_PATCH_ERROR ${String(error)}`);
    }
  });

  // Add a non-blocking "index updated" notice without touching DSH's own UI code.
  ctx.inject(['webServer'], (scope) => {
    try {
      const dispose = scope.webServer.tapIndex(html => {
        return html;
        if (!localPort || !html.includes('</body>')) return html;
        const script = [
          '(function(){',
          'var seen=null;',
          'function poll(){',
          "fetch('http://127.0.0.1:" + localPort + "/__update',{cache:'no-store'})",
          '.then(function(r){return r.json()})',
          '.then(function(d){',
          'var v=Number(d&&d.version)||0;',
          'if(seen===null){seen=v;return;}',
          'if(v<=seen)return;',
          'seen=v;',
          "if(sessionStorage.getItem('dsh-dedupe-dismiss')===String(v))return;",
          "var el=document.getElementById('dsh-dedupe-update');",
          'if(!el){',
          "el=document.createElement('div');el.id='dsh-dedupe-update';",
          "el.style.cssText='position:fixed;right:24px;bottom:24px;z-index:99999;display:flex;align-items:center;gap:10px;padding:10px 14px;border-radius:10px;background:#1f2937;color:#fff;box-shadow:0 8px 28px rgba(0,0,0,.25);font:13px sans-serif';",
          "el.innerHTML='<span>插件索引已全部加载，可刷新查看</span><button id=\"dsh-dedupe-reload\" style=\"cursor:pointer;border:0;border-radius:6px;padding:5px 10px;background:#fff;color:#111\">刷新</button><button id=\"dsh-dedupe-dismiss\" aria-label=\"关闭\" style=\"cursor:pointer;border:0;background:transparent;color:#aaa;font-size:16px\">×</button>';",
          'document.body.appendChild(el);',
          "document.getElementById('dsh-dedupe-reload').onclick=function(){fetch('http://127.0.0.1:" + localPort + "/__invalidate').finally(function(){location.reload()})};",
          "document.getElementById('dsh-dedupe-dismiss').onclick=function(){sessionStorage.setItem('dsh-dedupe-dismiss',String(v));el.remove()};",
          '}',
          '}).catch(function(){});',
          '}',
          'poll();setInterval(poll,3000);',
          '})();'
        ].join('\n');
        return html.replace('</body>', `<script>${script}</script></body>`);
      });
      if (typeof dispose === 'function') ctx.on?.('dispose', dispose);
    } catch {}
  });

  ctx.on?.('dispose', () => {
    fetchGuard?.dispose();
    server.close();
  });
}

export default { name, reusable, apply };
