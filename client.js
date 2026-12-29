window.__ModuleLoader__.load({
  id: 'dsh-index-dedupe',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useEffect, useState } = React;
    const PORTS = Array.from({ length: 21 }, (_, index) => 37921 + index);
    const isZh = () => /^zh/i.test(document.documentElement.lang || navigator.language || 'zh');
    const text = () => isZh()
      ? {
          tab: '已加载源', title: '已加载源', subtitle: '当前聚合插件的索引源状态',
          waiting: '等待加载', loaded: '已加载', failed: '加载失败',
          scan: '重新扫描', unreachable: '无法连接本地索引服务',
          summary: (loaded, totalSources, totalPlugins) => `已加载 ${loaded} / ${totalSources} 个源 · 去重后 ${totalPlugins} 个插件`
        }
      : {
          tab: 'Loaded sources', title: 'Loaded sources', subtitle: 'Index sources feeding the local aggregator',
          waiting: 'Waiting', loaded: 'Loaded', failed: 'Failed',
          scan: 'Scan again', unreachable: 'Cannot reach the local index service',
          summary: (loaded, totalSources, totalPlugins) => `${loaded} / ${totalSources} sources loaded · ${totalPlugins} plugins after dedupe`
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

    async function findBase() {
      const results = await Promise.all(PORTS.map(async port => {
        const health = await getJson(`http://127.0.0.1:${port}/health`, 700);
        return health?.ok ? `http://127.0.0.1:${port}` : null;
      }));
      return results.find(Boolean) || null;
    }

    function SourcesPanel() {
      const [state, setState] = useState({ loading: true, data: null });
      const [nonce, setNonce] = useState(0);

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
        const timer = setInterval(load, 4000);
        return () => { alive = false; clearInterval(timer); };
      }, [nonce]);

      const t = text();
      const data = state.data;
      const sources = Array.isArray(data?.sources) ? data.sources : [];
      const loaded = sources.filter(source => source.status === 'loaded').length;
      const muted = 'var(--dsw-alias-label-secondary, #6b7280)';
      const border = '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.22))';
      return h('section', { style: { padding: '18px 0 32px', maxWidth: 900, color: 'var(--dsw-alias-label-primary, #1f2937)' } },
        h('div', { style: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 16 } },
          h('div', null,
            h('h2', { style: { margin: 0, fontSize: 18, fontWeight: 600 } }, t.title),
            h('div', { style: { marginTop: 5, fontSize: 13, color: muted } }, t.subtitle)
          ),
          h('button', {
            type: 'button',
            onClick: () => { setState({ loading: true, data: null }); setNonce(value => value + 1); },
            style: { border: border, borderRadius: 8, padding: '6px 11px', background: 'transparent', color: 'inherit', cursor: 'pointer', font: 'inherit', fontSize: 12 }
          }, t.scan)
        ),
        !state.loading && !data
          ? h('div', { style: { marginTop: 20, color: muted, fontSize: 13 } }, t.unreachable)
          : h('div', { style: { marginTop: 16 } },
              h('div', { style: { fontSize: 13, color: muted, marginBottom: 8 } }, t.summary(loaded, sources.length, data?.total ?? 0)),
              sources.map(source => {
                const color = source.status === 'loaded' ? '#22a06b' : source.status === 'failed' ? '#d94a4a' : '#c48a1c';
                const label = source.status === 'loaded' ? t.loaded : source.status === 'failed' ? t.failed : t.waiting;
                const detail = source.status === 'loaded'
                  ? `${label} ${source.count ?? 0} · ${source.ms ?? 0}ms`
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
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        if (!ctx?.slots?.inject || !ctx?.slots?.register) return;
        ctx.slots.inject('plugins.tab', () => ctx.slots.register({
          name: 'plugins.tab',
          id: 'dsh-index-dedupe-sources',
          order: 20,
          label: () => text().tab
        }, SourcesPanel));
      }
    };
  }
});
