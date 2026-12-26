const MIRRORS = [
  'https://cdn.crashmc.com/',
  'https://gh-proxy.org/',
  'https://gh.monlor.com/',
  'https://gh.llkk.cc/',
  'https://gh.catmak.name/',
  'https://ghproxy.net/',
  'https://gh.ddlc.top/',
  'https://ghproxy.cc/'
];
const FAST_MIRRORS = MIRRORS.slice(0, 4);
const ICON_MIRRORS = ['https://cdn.crashmc.com/', 'https://gh.monlor.com/', 'https://gh-proxy.org/'];
const ICON_PATHS = [
  'icon.svg', 'icon.png', 'logo.svg', 'logo.png',
  'assets/icon.svg', 'assets/icon.png', 'assets/logo.svg', 'assets/logo.png'
];

function normalizeLanguage(value) {
  const tag = typeof value === 'string'
    ? value.trim().toLowerCase().replace(/_/g, '-')
    : '';
  return /^[a-z]{2,8}(?:-[a-z0-9]{1,8})*$/.test(tag) ? tag : '';
}

export function systemLanguage() {
  const candidates = [];
  try { candidates.push(Intl.DateTimeFormat().resolvedOptions().locale); } catch {}
  candidates.push(process.env.LC_ALL, process.env.LC_MESSAGES, process.env.LANG);
  for (const candidate of candidates) {
    const tag = normalizeLanguage(candidate);
    if (tag) return tag;
  }
  return 'en';
}

function languageChain(language) {
  const tag = normalizeLanguage(language) || systemLanguage();
  const parts = tag.split('-');
  const chain = parts.map((_, index) => parts.slice(0, parts.length - index).join('-'));
  if (!chain.includes('en')) chain.push('en');
  return [...new Set(chain)];
}

export function pickLocalized(value, language, fallback = '') {
  if (typeof value === 'string') return value.trim() ? value : fallback;
  if (!value || typeof value !== 'object') return fallback;
  const texts = {};
  for (const [key, text] of Object.entries(value)) {
    if (typeof text === 'string' && text.trim()) {
      texts[key.toLowerCase().replace(/_/g, '-')] = text;
    }
  }
  for (const lang of languageChain(language)) {
    if (texts[lang]) return texts[lang];
    if (lang.startsWith('zh')) {
      for (const alias of ['zh-cn', 'zh-hans', 'zh-sg', 'zh-hant', 'zh-tw']) {
        if (texts[alias]) return texts[alias];
      }
    }
    if (lang.startsWith('en')) {
      for (const alias of ['en-us', 'en-gb']) if (texts[alias]) return texts[alias];
    }
  }
  return texts.en || fallback;
}

function readmeCandidates(language) {
  const preferred = [];
  const add = name => { if (!preferred.includes(name)) preferred.push(name); };
  for (const lang of languageChain(language)) {
    if (lang === 'en') continue;
    if (lang.startsWith('zh')) {
      const variants = lang === 'zh'
        ? ['zh-CN', 'zh', 'zh_CN', 'zh-Hans', 'zh-TW', 'CN']
        : [lang, lang.replace('-', '_'), 'zh-CN', 'zh', 'zh-Hans', 'CN'];
      for (const alias of variants) {
        add(`README.${alias}.md`);
        add(`README_${alias}.md`);
      }
    } else {
      add(`README.${lang}.md`);
      add(`README_${lang}.md`);
      add(`README-${lang}.md`);
    }
  }
  return {
    preferred,
    fallback: ['README.md', 'readme.md', 'README.markdown', 'Readme.md']
  };
}

function chooseReadmeName(names, language) {
  const byLower = new Map();
  for (const name of names) {
    if (typeof name === 'string' && !name.includes('/')) byLower.set(name.toLowerCase(), name);
  }
  const candidates = readmeCandidates(language);
  for (const candidate of [...candidates.preferred, ...candidates.fallback]) {
    const hit = byLower.get(candidate.toLowerCase());
    if (hit) return hit;
  }
  return [...byLower.values()].find(name => /^readme(?:\.[^/]+)?\.md$/i.test(name)) || null;
}

const failedCache = new Map();
const FAIL_TTL = 30 * 1000;
const listingCache = new Map();
const LISTING_TTL = 10 * 60 * 1000;
const sourceCooldown = new Map();
let mirrorCursor = 0;
let npmCursor = 0;

function sourceHost(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}

function coolDown(url, ms = 30000) {
  const host = sourceHost(url);
  if (!host) return;
  sourceCooldown.set(host, Math.max(sourceCooldown.get(host) || 0, Date.now() + ms));
}

function healthyBases(list) {
  const now = Date.now();
  return list.filter(base => (sourceCooldown.get(sourceHost(base)) || 0) <= now);
}

function nextMirrors(count = 1) {
  const list = healthyBases(MIRRORS);
  const pool = list.length ? list : MIRRORS;
  const start = mirrorCursor++ % pool.length;
  return Array.from({ length: Math.min(count, pool.length) }, (_, i) => pool[(start + i) % pool.length]);
}

function primaryMirrors() {
  const healthy = healthyBases(FAST_MIRRORS);
  return healthy.length ? healthy : FAST_MIRRORS;
}

function responseFailed(url, status) {
  if (status === 429) coolDown(url, 20000);
  else if (status === 403 || status >= 500) coolDown(url, 15000);
}

function parseRepo(url) {
  if (!url || typeof url !== 'string') return null;
  const m = url.match(/github\.com[/:]([^/]+)\/([^/#?\s]+)/i);
  if (!m) return null;
  return { owner: m[1], repo: m[2].replace(/\.git$/i, '') };
}

async function listRepoFiles(owner, repo, dir, timeoutMs) {
  const key = `${owner}/${repo}/${dir}`.toLowerCase();
  const cached = listingCache.get(key);
  if (cached && Date.now() - cached.at < LISTING_TTL) return cached.promise;
  const encodedDir = dir.split('/').filter(Boolean).map(encodeURIComponent).join('/');
  const url = `https://api.github.com/repos/${owner}/${repo}/contents${encodedDir ? `/${encodedDir}` : ''}`;
  const headers = {
    accept: 'application/vnd.github+json',
    'user-agent': 'dsh-index-dedupe/1.6'
  };
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (token) headers.authorization = `Bearer ${token}`;
  const promise = (async () => {
    try {
      const res = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(Math.max(1000, Math.min(timeoutMs, 5000)))
      });
      if (!res.ok) return null;
      const data = await res.json();
      if (!Array.isArray(data)) return null;
      return data.filter(item => item?.type === 'file' && typeof item.name === 'string').map(item => item.name);
    } catch {
      return null;
    }
  })();
  listingCache.set(key, { at: Date.now(), promise });
  return promise;
}

async function fetchText(url, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'user-agent': 'dsh-index-dedupe/1.6' },
      redirect: 'follow'
    });
    if (!res.ok) {
      responseFailed(url, res.status);
      return null;
    }
    const text = await res.text();
    if (/<!doctype html|<html/i.test(text.slice(0, 200))) {
      coolDown(url, 30000);
      return null;
    }
    return text;
  } catch {
    coolDown(url, 10000);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchBuf(url, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'user-agent': 'dsh-index-dedupe/1.6' },
      redirect: 'follow'
    });
    if (!res.ok) {
      responseFailed(url, res.status);
      return null;
    }
    const type = (res.headers.get('content-type') || '').toLowerCase();
    if (type.startsWith('text/html')) {
      coolDown(url, 30000);
      await res.body?.cancel().catch(() => {});
      return null;
    }
    return await res.arrayBuffer();
  } catch {
    coolDown(url, 10000);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function firstOf(promises) {
  const valid = promises.map(promise => promise.then(value => {
    if (!value) throw new Error('empty');
    return value;
  }));
  try {
    return await Promise.any(valid);
  } catch {
    return null;
  }
}

function rawUrls(owner, repo, branch, file) {
  const raw = `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${file}`;
  const urls = [];
  if (healthyBases(['https://cdn.jsdelivr.net/']).length) {
    urls.push(`https://cdn.jsdelivr.net/gh/${owner}/${repo}@${branch}/${file}`);
  }
  for (const mirror of primaryMirrors().slice(0, 2)) urls.push(`${mirror}${raw}`);
  return urls;
}

function iconUrls(owner, repo, branch, file) {
  const raw = `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${file}`;
  const [mirror] = primaryMirrors();
  return mirror ? [`${mirror}${raw}`] : [];
}

async function tryRawText(owner, repo, branch, file, timeoutMs, allowExtra = true) {
  const key = `${owner}/${repo}/${branch}/${file}`;
  const failedAt = failedCache.get(key);
  if (failedAt && Date.now() - failedAt < FAIL_TTL) return null;

  const primary = rawUrls(owner, repo, branch, file);
  let text = await firstOf(primary.map(url => fetchText(url, timeoutMs)));
  if (!text && allowExtra) {
    const [mirror] = nextMirrors(1);
    const extra = mirror
      ? `${mirror}https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${file}`
      : '';
    if (extra && !primary.includes(extra)) text = await fetchText(extra, timeoutMs);
  }
  if (text) return text;

  failedCache.set(key, Date.now());
  return null;
}

async function tryRawBuf(owner, repo, branch, file, timeoutMs) {
  const key = `buf:${owner}/${repo}/${branch}/${file}`;
  const failedAt = failedCache.get(key);
  if (failedAt && Date.now() - failedAt < FAIL_TTL) return null;

  const buf = await firstOf(rawUrls(owner, repo, branch, file)
    .map(url => fetchBuf(url, timeoutMs).then(value => value && value.byteLength > 50 ? value : null)));
  if (buf) return buf;

  failedCache.set(key, Date.now());
  return null;
}

async function tryIconBuf(owner, repo, branch, file, timeoutMs) {
  const key = `icon:${owner}/${repo}/${branch}/${file}`;
  const failedAt = failedCache.get(key);
  if (failedAt && Date.now() - failedAt < FAIL_TTL) return null;

  const buf = await firstOf(iconUrls(owner, repo, branch, file)
    .map(url => fetchBuf(url, timeoutMs).then(value => value && value.byteLength > 50 ? value : null)));
  if (buf) return buf;

  failedCache.set(key, Date.now());
  return null;
}

function iconMime(path = '') {
  const clean = String(path).split(/[?#]/)[0].toLowerCase();
  if (clean.endsWith('.svg')) return 'image/svg+xml';
  if (clean.endsWith('.jpg') || clean.endsWith('.jpeg')) return 'image/jpeg';
  if (clean.endsWith('.webp')) return 'image/webp';
  if (clean.endsWith('.gif')) return 'image/gif';
  return 'image/png';
}

async function findIcon(owner, repo, branch, timeoutMs, dir = '') {
  for (let i = 0; i < ICON_PATHS.length; i += 4) {
    const found = await firstOf(ICON_PATHS.slice(i, i + 4).map(async path => {
      const buf = await tryIconBuf(owner, repo, branch, inRepo(dir, path), timeoutMs);
      return buf ? { path, buf } : null;
    }));
    if (found) {
      return `data:${iconMime(found.path)};base64,${Buffer.from(found.buf).toString('base64')}`;
    }
  }
  return null;
}

async function findNpmIcon(name, version, timeoutMs) {
  if (!name || !version) return null;
  const bases = [
    `https://unpkg.com/${name}@${version}/`,
    `https://cdn.jsdelivr.net/npm/${name}@${version}/`,
    `https://registry.npmmirror.com/${name}/${version}/files/`
  ];
  const healthy = healthyBases(bases);
  const pool = healthy.length ? healthy : bases;
  const base = pool[npmCursor++ % pool.length];
  const manifest = await fetchText(base + 'package.json', timeoutMs);
  if (manifest) {
    try {
      const parsed = JSON.parse(manifest);
      let icon = [parsed?.icon, parsed?.logo, parsed?.dsh?.icon, parsed?.dsh?.bundle?.icon, parsed?.exports?.['./icon']]
        .find(value => typeof value === 'string' && value.trim());
      if (icon) {
        icon = icon.trim();
        const target = /^https?:\/\//i.test(icon) ? icon : base + icon.replace(/^\.?\//, '');
        const buf = await fetchBuf(target, timeoutMs);
        if (buf && buf.byteLength > 50) {
          return `data:${iconMime(icon)};base64,${Buffer.from(buf).toString('base64')}`;
        }
      }
    } catch {
      // Ignore malformed manifests and try the conventional icon paths.
    }
  }
  return null;
}

async function findOwnerAvatar(owner, timeoutMs, extraUrls = []) {
  const id = encodeURIComponent(owner);
  const urls = [
    `https://cdn.crashmc.com/https://github.com/${id}.png?size=128`,
    `https://gh-proxy.org/https://github.com/${id}.png?size=128`,
    `https://github.com/${id}.png?size=128`,
    `https://avatars.githubusercontent.com/${id}?s=128`,
    ...extraUrls.filter(url => typeof url === 'string' && /^https:\/\//i.test(url))
  ];
  const buf = await firstOf(urls.map(async url => {
    const data = await fetchBuf(url, timeoutMs);
    return data && data.byteLength > 200 ? data : null;
  }));
  return buf ? `data:image/png;base64,${Buffer.from(buf).toString('base64')}` : null;
}

const repoMetaCache = new Map();
function findRepoMeta(owner, repo, timeoutMs) {
  const key = `${owner}/${repo}`.toLowerCase();
  if (repoMetaCache.has(key)) return repoMetaCache.get(key);
  const pending = (async () => {
    try {
      const res = await fetch(`https://api.github.com/repos/${owner}/${repo}`, {
        headers: { 'user-agent': 'dsh-index-dedupe/1.6', accept: 'application/vnd.github+json' },
        signal: AbortSignal.timeout(Math.min(timeoutMs, 5000))
      });
      if (!res.ok) return null;
      const data = await res.json();
      return { branch: data.default_branch || '', avatar: data.owner?.avatar_url || '' };
    } catch {
      return null;
    }
  })();
  repoMetaCache.set(key, pending);
  return pending;
}

function repositoryDirectory(plugin) {
  const declared = typeof plugin.repository === 'object' ? plugin.repository?.directory : '';
  const source = plugin.versions?.[0]?.source;
  const repoUrl = plugin.repository?.url || plugin.repository || '';
  let value = typeof declared === 'string' && declared.trim() ? declared : '';
  if (!value && source?.type === 'git' && source.path && source.url) {
    const identity = url => {
      try {
        const parsed = new URL(String(url).replace(/^git\+/, ''));
        return `${parsed.hostname}${parsed.pathname}`.replace(/\.git$/i, '').replace(/\/+$/g, '').toLowerCase();
      } catch (error) {
        return '';
      }
    };
    if (identity(source.url) === identity(repoUrl)) value = source.path;
  }
  if (typeof value !== 'string') return '';
  const dir = value.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!dir || dir.split('/').some(part => !part || part === '.' || part === '..')) return '';
  return dir;
}

function inRepo(dir, file) {
  return dir ? `${dir}/${file}` : file;
}

// Confirmed icon paths for plugins whose icons are not at the repository root.
const ICON_OVERRIDES = {
  'dsh-plugin-reasonix': [
    'desktop/electron/assets/icon.svg',
    'desktop/electron/assets/icon.png'
  ],
  '@everos-ai/dsh-plugin': [
    'codex-directory/assets/everos-icon-512-square.png',
    'antigravity/assets/everos-logo.png'
  ],
  '@memtensor/memos-local-plugin': [
    'apps/memos-local-plugin/viewer/public/memos-logo.svg',
    'apps/MemOS-Cloud-OpenClaw-Plugin/lib/config-ui/icon.svg'
  ],
  'deepseek-bot': ['app/assets/icon.svg', 'docs/images/logo.svg'],
  'billion-context': ['docs/logo.svg'],
  'yao': ['yao/data/icons/icon.png'],
  'dsh-whale-widget': ['icon.png'],
  'dsh-web': ['docs/dsh-web-banner.png']
};

async function findOverrideIcon(owner, repo, files, timeoutMs) {
  const found = await firstOf(files.map(async file => {
    const buf = await tryRawBuf(owner, repo, 'HEAD', file, timeoutMs);
    return buf ? { file, buf } : null;
  }));
  return found
    ? `data:${iconMime(found.file)};base64,${Buffer.from(found.buf).toString('base64')}`
    : null;
}

export async function buildIconEntry(plugin, timeoutMs = 4000) {
  const source = typeof plugin.iconSource === 'string' ? plugin.iconSource : '';
  if (source.startsWith('data:image/')) return { icon: source };
  if (/^https?:\/\//i.test(source) && !/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//i.test(source)) {
    const buf = await fetchBuf(source, timeoutMs);
    if (buf && buf.byteLength > 50) {
      return { icon: `data:${iconMime(source)};base64,${Buffer.from(buf).toString('base64')}` };
    }
  }
  const repo = parseRepo(plugin.repository?.url || plugin.repository || plugin.homepage || '');
  if (repo) {
    const overrides = ICON_OVERRIDES[plugin.name];
    if (overrides) {
      const icon = await findOverrideIcon(repo.owner, repo.repo, overrides, timeoutMs);
      if (icon) return { icon };
    }
  }
  const tasks = [];
  let settled = false;
  const version = plugin.versions?.[0]?.version;
  if (version) tasks.push(findNpmIcon(plugin.name, version, timeoutMs));
  if (repo) {
    const dir = repositoryDirectory(plugin);
    tasks.push(findIcon(repo.owner, repo.repo, 'HEAD', timeoutMs, dir));
    tasks.push(new Promise(resolve => {
      const timer = setTimeout(() => {
        if (settled) return resolve(null);
        findOwnerAvatar(repo.owner, timeoutMs).then(resolve, () => resolve(null));
      }, 1800);
      timer.unref?.();
    }));
  }
  const icon = await firstOf(tasks);
  settled = true;
  return { icon };
}

export async function buildDetailsEntry(plugin, timeoutMs = 4000, { includeIcon = true, language = systemLanguage() } = {}) {
  const repoUrl = plugin.repository?.url || plugin.repository || plugin.homepage || '';
  const repo = parseRepo(repoUrl);
  if (!repo) {
    return {
      title: plugin.title,
      description: plugin.description,
      readme: '',
      icon: null
    };
  }
  const dir = repositoryDirectory(plugin);

  let found = null;
  const deadline = Date.now() + timeoutMs;
  const readDirect = async name => {
    const remaining = deadline - Date.now();
    if (remaining <= 0 || !name) return null;
    return tryRawText(repo.owner, repo.repo, 'HEAD', inRepo(dir, name), Math.min(timeoutMs, remaining));
  };
  // One directory listing tells us the exact README filename; avoid guessing candidates.
  const files = await listRepoFiles(repo.owner, repo.repo, dir, timeoutMs);
  const targetName = files ? chooseReadmeName(files, language) : 'README.md';
  const readme = await readDirect(targetName);
  if (readme) found = { branch: 'HEAD', readme };
  if (!found && targetName && targetName.toLowerCase() !== 'readme.md') {
    const plain = files ? files.find(name => name.toLowerCase() === 'readme.md') : 'README.md';
    const fallback = await readDirect(plain);
    if (fallback) found = { branch: 'HEAD', readme: fallback };
  }
  if (!found) {
    for (const branch of ['main', 'master']) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const readme = await tryRawText(repo.owner, repo.repo, branch, inRepo(dir, 'README.md'), Math.min(timeoutMs, remaining));
      if (readme) { found = { branch, readme }; break; }
    }
  }
  if (found) {
    const icon = includeIcon ? await findIcon(repo.owner, repo.repo, found.branch, timeoutMs, dir) : null;
    return {
      title: plugin.title,
      description: plugin.description,
      readme: found.readme,
      icon
    };
  }

  const raw = `https://raw.githubusercontent.com/${repo.owner}/${repo.repo}/HEAD/${inRepo(dir, 'README.md')}`;
  const fallbackTitle = pickLocalized(plugin.title, language, plugin.name);
  const chinese = (normalizeLanguage(language) || systemLanguage()).startsWith('zh');
  const links = [
    `https://cdn.crashmc.com/${raw}`,
    `https://gh-proxy.org/${raw}`,
    `https://gh.monlor.com/${raw}`
  ];
  return {
    title: plugin.title,
    description: plugin.description,
    readme: [
      `# ${fallbackTitle}`,
      '',
      chinese ? 'README 暂时没直接取到，可以点下面的镜像链接打开：' : 'README could not be loaded directly. Try one of these mirrors:',
      '',
      ...links.map((link, index) => chinese ? `- [镜像 ${index + 1}](${link})` : `- [Mirror ${index + 1}](${link})`)
    ].join('\n'),
    icon: includeIcon ? await findIcon(repo.owner, repo.repo, 'HEAD', timeoutMs, dir) : null,
    missing: true
  };
}
