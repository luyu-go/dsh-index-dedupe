window.__ModuleLoader__.load({
  id: 'dsh-index-dedupe',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useEffect, useState } = React;
    const PORTS = Array.from({ length: 60 }, (_, index) => 37921 + index);
    const isZh = () => /^zh/i.test(document.documentElement.lang || navigator.language || 'zh');
    const text = () => isZh()
      ? {
          tab: '已加载源', title: '已加载源', subtitle: '当前聚合插件的索引源状态',
          waiting: '等待加载', loaded: '已加载', failed: '加载失败', cached: '上次成功缓存',
          scan: '重新扫描', reloadAll: '重新加载所有源', reloading: '正在强制刷新所有源', reloadDone: '所有源已重新加载', reloadFail: '重新加载失败', unreachable: '无法连接本地索引服务',
          summary: (loaded, totalSources, totalPlugins) => `已加载 ${loaded} / ${totalSources} 个源 · 去重后 ${totalPlugins} 个插件`,
          searching: '正在搜索 npm 与 GitHub…'
        }
      : {
          tab: 'Loaded sources', title: 'Loaded sources', subtitle: 'Index sources feeding the local aggregator',
          waiting: 'Waiting', loaded: 'Loaded', failed: 'Failed', cached: 'last good cache',
          scan: 'Scan again', reloadAll: 'Reload all sources', reloading: 'Force-reloading all sources', reloadDone: 'All sources reloaded', reloadFail: 'Reload failed', unreachable: 'Cannot reach the local index service',
          summary: (loaded, totalSources, totalPlugins) => `${loaded} / ${totalSources} sources loaded · ${totalPlugins} plugins after dedupe`,
          searching: 'Searching npm and GitHub…'
        };

    async function getJson(url, timeout = 1200) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeout);
      try {
        const response = await fetch(url, { signal: controller.signal, cache: 'no-store' });
        if (!response.ok) return null;
        return await response.json();
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    }

    async function postJson(url, timeout = 8000) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeout);
      try {
        const response = await fetch(url, { method: 'POST', signal: controller.signal, cache: 'no-store' });
        if (!response.ok) return null;
        return await response.json();
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    }

    let cachedBase = null;
    let cachedBaseAt = 0;
    async function findBase(force = false) {
      if (!force && cachedBase && Date.now() - cachedBaseAt < 30000) return cachedBase;
      const results = await Promise.all(PORTS.map(async port => {
        const base = `http://127.0.0.1:${port}`;
        const sources = await getJson(`${base}/sources`, 1000);
        return sources && Array.isArray(sources.sources) ? { base, port } : null;
      }));
      const found = results.filter(Boolean).sort((left, right) => right.port - left.port)[0]?.base || null;
      if (found) { cachedBase = found; cachedBaseAt = Date.now(); }
      else { cachedBase = null; cachedBaseAt = 0; }
      return found;
    }

    function onDiscoverPage() {
      try {
        const labels = [...document.querySelectorAll('[data-plugin-header-part="tabs"] [data-text], [data-plugin-header-part="tabs"] [role="tab"], [role="tab"]')];
        const tabs = labels.map(label => label.closest('[role="tab"],button') || label).filter((tab, index, all) => all.indexOf(tab) === index);
        const discover = tabs.find(tab => /^(发现|Discover)$/i.test(String(tab.getAttribute?.('data-text') || tab.textContent || '').trim()));
        if (!discover) return false;
        return discover.getAttribute('aria-selected') === 'true'
          || discover.getAttribute('data-state') === 'active'
          || discover.getAttribute('aria-current') === 'page'
          || /(?:^|\s)(?:active|selected)(?:\s|$)/i.test(String(discover.className || ''));
      } catch {
        return false;
      }
    }

    function SourcesPanel() {
      const [state, setState] = useState({ loading: true, data: null });
      const [nonce, setNonce] = useState(0);
      const [open, setOpen] = useState(false);
      const [visible, setVisible] = useState(false);
      const [reloading, setReloading] = useState(false);
      const [notice, setNotice] = useState(null);
      const [searching, setSearching] = useState(null);
      const reloadStartedAt = React.useRef(0);

      useEffect(() => {
        let alive = true;
        let activeBase = null;
        async function load() {
          if (!activeBase) activeBase = await findBase();
          if (!alive) return;
          const data = activeBase ? await getJson(`${activeBase}/sources`, 1800) : null;
          if (!alive) return;
          if (!data) activeBase = null;
          setState({ loading: false, data });
        }
        load();
        const timer = setInterval(load, reloading || state.data?.refreshing ? 1000 : 4000);
        return () => { alive = false; clearInterval(timer); };
      }, [nonce, reloading]);

      useEffect(() => {
        if (!state.data || !reloading) return;
        const last = state.data.lastRefresh;
        if (last && Number(last.finishedAt) >= reloadStartedAt.current) {
          setReloading(false);
          setNotice(last?.error ? { ok: false, text: `${text().reloadFail}: ${last.error}` } : { ok: true, text: text().reloadDone });
        }
      }, [state.data, reloading]);

      useEffect(() => {
        let timer = null;
        let last = '';
        let seq = 0;
        const onInput = event => {
          const el = event.target;
          if (!el || el.tagName !== 'INPUT') return;
          const placeholder = String(el.getAttribute('placeholder') || '');
          if (!/搜索插件|Search plugins/i.test(placeholder)) return;
          const query = String(el.value || '').trim();
          if (!query || query === last) return;
          last = query;
          clearTimeout(timer);
          const current = ++seq;
          timer = setTimeout(async () => {
            setSearching(query);
            const base = await findBase();
            if (!base || current !== seq) { if (current === seq) setSearching(null); return; }
            try {
              const result = await getJson(`${base}/search?q=${encodeURIComponent(query)}`, 8000);
              if (result?.added && current === seq) await getJson(`${base}/__invalidate`, 2000);
            } finally {
              if (current === seq) setSearching(null);
            }
          }, 400);
        };
        document.addEventListener('input', onInput, true);
        return () => {
          document.removeEventListener('input', onInput, true);
          clearTimeout(timer);
        };
      }, []);

      const baseRef = React.useRef(null);
      async function reloadAll() {
        if (reloading) return;
        const t0 = text();
        setReloading(true);
        setNotice({ ok: true, text: `${t0.reloading}…` });
        reloadStartedAt.current = Date.now();
        setState(prev => ({ ...prev, data: prev.data ? { ...prev.data, sources: [], refreshing: { force: true, done: 0, total: prev.data.sources?.length || 0, startedAt: reloadStartedAt.current } } : prev.data }));
        const base = baseRef.current || await findBase();
        baseRef.current = base;
        const res = base ? await postJson(`${base}/reload`) : null;
        if (!res?.ok) {
          setReloading(false);
          setNotice({ ok: false, text: t0.reloadFail });
          return;
        }
        setNonce(value => value + 1);
      }

      useEffect(() => {
        let last = false;
        const sync = () => {
          const next = onDiscoverPage();
          if (next === last) return;
          last = next;
          setVisible(next);
          if (!next) setOpen(false);
        };
        sync();
        const observer = new MutationObserver(sync);
        observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-selected', 'aria-current', 'data-state', 'class'] });
        const timer = setInterval(sync, 150);
        window.addEventListener('popstate', sync);
        window.addEventListener('hashchange', sync);
        return () => {
          observer.disconnect();
          clearInterval(timer);
          window.removeEventListener('popstate', sync);
          window.removeEventListener('hashchange', sync);
        };
      }, []);

      const t = text();
      const data = state.data;
      const sources = Array.isArray(data?.sources) ? data.sources : [];
      const loaded = sources.filter(source => source.status === 'loaded').length;
      const progress = data?.refreshing;
      const muted = 'var(--dsw-alias-label-secondary, #6b7280)';
      const border = '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.22))';
      if (!visible) return null;
      const panel = h('section', {
        style: { position: 'fixed', right: 20, bottom: 20, zIndex: 9998, pointerEvents: 'auto', width: 'min(380px, calc(100vw - 40px))', maxHeight: '62vh', overflow: 'auto', padding: '14px 16px 16px', borderRadius: 12, background: 'var(--dsw-alias-bg-module-platform, #fff)', color: 'var(--dsw-alias-label-primary, #1f2937)', boxShadow: '0 12px 36px rgba(0,0,0,.22)', border }
      },
        h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 } },
          h('div', { style: { fontSize: 13, fontWeight: 600 } }, `${t.title} · ${loaded}/${sources.length}${progress ? ` · ${progress.done}/${progress.total}` : ''}`),
          h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
            h('button', { type: 'button', disabled: reloading, onClick: reloadAll, title: t.reloadAll, style: { border, borderRadius: 6, padding: '3px 8px', background: 'transparent', color: 'var(--dsw-alias-label-primary, #1f2937)', cursor: reloading ? 'wait' : 'pointer', font: 'inherit', fontSize: 12, opacity: reloading ? 0.6 : 1, whiteSpace: 'nowrap' } }, reloading ? `${t.reloading}…` : t.reloadAll),
            h('button', { type: 'button', onClick: () => { setState({ loading: true, data: null }); setNonce(value => value + 1); }, style: { border: 0, background: 'transparent', color: muted, cursor: 'pointer', font: 'inherit', fontSize: 12 } }, t.scan),
            h('button', { type: 'button', onClick: () => setOpen(false), 'aria-label': '收起', style: { border: 0, background: 'transparent', color: muted, cursor: 'pointer', font: 'inherit', fontSize: 16, lineHeight: 1 } }, '×')
          )
        ),
        notice ? h('div', { style: { marginTop: 8, fontSize: 12, color: notice.ok ? '#22a06b' : '#d94a4a' } }, notice.text) : null,
        !state.loading && !data
          ? h('div', { style: { marginTop: 14, color: muted, fontSize: 13 } }, t.unreachable)
          : h('div', { style: { marginTop: 10 } },
              h('div', { style: { fontSize: 13, color: muted, marginBottom: 8 } }, t.summary(loaded, sources.length, data?.total ?? 0)),
              sources.map(source => {
                const color = source.status === 'loaded' ? '#22a06b' : source.status === 'failed' ? '#d94a4a' : '#c48a1c';
                const label = source.status === 'loaded' ? t.loaded : source.status === 'failed' ? t.failed : t.waiting;
                const detail = source.status === 'loaded'
                  ? `${label}${source.cached ? `（${t.cached}）` : ''} ${source.count ?? 0} · ${source.ms ?? 0}ms`
                  : source.status === 'failed' ? `${label}: ${source.err || ''}` : label;
                return h('div', { key: source.url, style: { display: 'flex', gap: 10, padding: '10px 0', borderBottom: border } },
                  h('span', { style: { width: 8, height: 8, borderRadius: 8, background: color, flex: 'none', marginTop: 5 } }),
                  h('div', { style: { minWidth: 0, flex: 1 } },
                    h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: 8 } },
                      h('span', { style: { fontSize: 13, fontWeight: 600 } }, source.name),
                      h('span', { style: { fontSize: 12, color: muted } }, detail)
                    ),
                    h('div', { style: { marginTop: 3, fontSize: 11, color: muted, wordBreak: 'break-all', lineHeight: 1.45 } }, source.url)
                  )
                );
              })
            )
      );
      const content = open ? panel : h('button', {
        type: 'button',
        onClick: () => setOpen(true),
        style: { position: 'fixed', right: 20, bottom: 20, zIndex: 9998, pointerEvents: 'auto', border: border, borderRadius: 999, padding: '8px 13px', background: 'var(--dsw-alias-bg-module-platform, #fff)', color: 'var(--dsw-alias-label-primary, #1f2937)', boxShadow: '0 6px 20px rgba(0,0,0,.18)', cursor: 'pointer', font: 'inherit', fontSize: 12, whiteSpace: 'nowrap' }
      }, `${t.title} · ${loaded}/${sources.length}`);
      return h(React.Fragment, null,
        searching ? h('div', {
          role: 'status',
          style: { position: 'fixed', right: 20, bottom: 68, zIndex: 9999, pointerEvents: 'none', padding: '7px 12px', borderRadius: 999, background: '#1f2937', color: '#fff', font: 'inherit', fontSize: 12, boxShadow: '0 4px 14px rgba(0,0,0,.25)', whiteSpace: 'nowrap' }
        }, `${t.searching} 「${searching}」`) : null,
        content
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        if (!ctx?.slots?.inject || !ctx?.slots?.register) return;
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'dsh-index-dedupe-status',
          order: 100
        }, SourcesPanel));
      }
    };
  }
});
