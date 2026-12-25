const PATCH_KEY = Symbol.for('dsh-index-dedupe.fetch-fallback');
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export const DEFAULT_RAW_MIRRORS = [
  'https://cdn.crashmc.com/',
  'https://gh-proxy.org/',
  'https://gh.monlor.com/',
  'https://gh.llkk.cc/',
  'https://gh.catmak.name/',
  'https://ghproxy.net/',
  'https://gh.ddlc.top/',
  'https://ghproxy.cc/'
];

function retryableStatus(status) {
  return status === 403 || status === 429 || status >= 500 || (status >= 300 && status < 400);
}

function abortError(signal) {
  return signal?.reason instanceof Error
    ? signal.reason
    : new DOMException('The operation was aborted', 'AbortError');
}

function hostOf(base) {
  try { return new URL(base).hostname; } catch { return ''; }
}

function markMirrorFailure(state, base) {
  const host = hostOf(base);
  if (!host) return;
  state.mirrorCooldown.set(host, Date.now() + 20000);
}

function firstAccepted(promises) {
  return new Promise((resolve, reject) => {
    let pending = promises.length;
    let settled = false;
    let lastError = null;
    for (const promise of promises) {
      promise.then(value => {
        if (settled) return;
        settled = true;
        resolve(value);
      }, error => {
        lastError = error;
        pending--;
        if (pending === 0 && !settled) {
          settled = true;
          reject(lastError);
        }
      });
    }
  });
}

async function fetchRawWithFallback(state, input, init, url) {
  const callerSignal = init?.signal;
  const timeout = AbortSignal.timeout(state.mirrorTimeoutMs);
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
  const now = Date.now();
  const healthy = state.rawMirrors.filter(base =>
    (state.mirrorCooldown.get(hostOf(base)) || 0) <= now
  );
  const pool = healthy.length ? healthy : state.rawMirrors;
  const raceMirrors = pool.slice(0, 2);
  const fallbacks = pool.slice(2);

  const attempt = async base => {
    let response;
    try {
      response = await state.originalFetch(base ? `${base}${url.href}` : input, {
        ...(init || {}),
        signal,
        ...(base ? { redirect: 'follow' } : {})
      });
    } catch (error) {
      if (base) markMirrorFailure(state, base);
      throw error;
    }
    if (signal.aborted) {
      await response.body?.cancel().catch(() => {});
      throw callerSignal?.aborted ? abortError(callerSignal) : new DOMException('The operation timed out', 'TimeoutError');
    }
    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    const htmlLanding = response.status === 200 && contentType.startsWith('text/html');
    const acceptable = (response.ok && !htmlLanding) || (response.status >= 400 && response.status < 500
      && response.status !== 403 && response.status !== 429);
    if (!acceptable) {
      if (base && (htmlLanding || response.status === 403 || response.status === 429 || response.status >= 500)) {
        markMirrorFailure(state, base);
      }
      await response.body?.cancel().catch(() => {});
      throw new TypeError(`fetch failed with HTTP ${response.status} for ${base ? base + url.href : url.href}`);
    }
    return response;
  };

  // Always race the known-fast mirrors; extra mirrors are sequential fallbacks.
  let lastError = null;
  try {
    const wave = [attempt(null)];
    for (const base of raceMirrors) wave.push(attempt(base));
    return await firstAccepted(wave);
  } catch (error) {
    lastError = error;
  }
  if (callerSignal?.aborted) throw abortError(callerSignal);
  if (signal.aborted) throw new DOMException('The operation timed out', 'TimeoutError');
  for (const base of fallbacks) {
    try {
      return await attempt(base);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new TypeError(`fetch failed for ${url.href}`);
}

/**
 * Install one process-wide fetch wrapper for this plugin.
 *
 * It does two narrow things:
 * 1. Lets the host's plugin-market fetch this index from the actual listening
 *    port when another stale instance still occupies the configured port.
 * 2. Retries failed GitHub raw reads through reachable prefixes, preserving
 *    definite responses such as 404.
 */
export function installFetchFallback({ configuredPort, rawMirrors, mirrorTimeoutMs = 5000, resolveRaw, onRaw } = {}) {
  const g = globalThis;
  let state = g[PATCH_KEY];
  if (!state) {
    if (typeof g.fetch !== 'function') return { setActualPort() {}, dispose() {} };
    state = {
      originalFetch: g.fetch.bind(g),
      localRoutes: new Map(),
      rawMirrors: Array.isArray(rawMirrors) && rawMirrors.length ? rawMirrors : DEFAULT_RAW_MIRRORS,
      mirrorTimeoutMs,
      mirrorCooldown: new Map(),
      mirrorCursor: 0,
      resolveRaw: typeof resolveRaw === 'function' ? resolveRaw : null,
      onRaw: typeof onRaw === 'function' ? onRaw : null
    };
    g[PATCH_KEY] = state;
    g.fetch = function dshIndexDedupeFetch(input, init) {
      let url;
      try {
        url = new URL(typeof input === 'string' || input instanceof URL ? input : input?.url);
      } catch {
        return state.originalFetch(input, init);
      }

      if (LOCAL_HOSTS.has(url.hostname)) {
        const route = state.localRoutes.get(url.port);
        if (route?.actualPort && String(route.actualPort) !== url.port) {
          const rewritten = new URL(url.href);
          rewritten.port = String(route.actualPort);
          const nextInput = input instanceof Request ? new Request(rewritten.href, input) : rewritten.href;
          return state.originalFetch(nextInput, init);
        }
      }

      const method = String(init?.method || input?.method || 'GET').toUpperCase();
      if (url.hostname === 'raw.githubusercontent.com' && (method === 'GET' || method === 'HEAD')) {
        try { state.onRaw?.(url.href); } catch {}
        const localUrl = state.resolveRaw?.(url.href);
        if (localUrl) return state.originalFetch(localUrl, init);
        return fetchRawWithFallback(state, input, init, url);
      }
      return state.originalFetch(input, init);
    };
  }

  if (Array.isArray(rawMirrors) && rawMirrors.length) state.rawMirrors = rawMirrors;
  if (typeof resolveRaw === 'function') state.resolveRaw = resolveRaw;
  if (typeof onRaw === 'function') state.onRaw = onRaw;
  const token = Symbol('route');
  const key = String(configuredPort ?? '');
  const route = { token, actualPort: null };
  state.localRoutes.set(key, route);
  let disposed = false;

  return {
    setActualPort(actualPort) {
      if (!disposed && state.localRoutes.get(key)?.token === token) route.actualPort = String(actualPort);
    },
    dispose() {
      disposed = true;
      if (state.localRoutes.get(key)?.token === token) state.localRoutes.delete(key);
    }
  };
}
