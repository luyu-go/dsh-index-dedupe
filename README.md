# dsh-index-dedupe

A DeepSeek Harness (DSH) plugin that aggregates multiple plugin-market indexes, deduplicates them, and serves the result locally to DSH, with accelerated plugin details (README) and icon loading.

## Features

- Aggregates and deduplicates multiple market index sources with incremental loading: the first source to finish is shown first.
- Refreshes the Discover list whenever a source finishes, without reloading the page; existing entries keep their original order.
- Local detail endpoint `/detail/<plugin>`: reads the repository README first, with fallbacks for `HEAD`, subdirectories, `README.zh-CN.md`, and similar variants.
- Returns clickable mirror links when README retrieval fails, so the details page is never left blank.
- Local icon endpoint `/icon/<plugin>`: combines index icon sources, npm `package.json` icons, common repository icon paths, and owner avatars.
- Batch-aware icon queue: requests within the same batch keep their arrival order; a gap of more than 1.5 seconds starts a new priority batch. Opening a plugin detail prioritizes that plugin's icon.
- Ordinary icon loading pauses while README is being read, and old icon batches are discarded when switching details.
- Compatibility badges: uses DSH's own compatibility evaluator and marks entries whose versions are all incompatible.
- Network fallback for GitHub raw requests, with short cooldowns for rate-limited mirrors.

## Installation

Install the package, enable it in the DSH plugin settings, and restart DSH:

```bash
pnpm add dsh-index-dedupe
```

> This plugin hooks DSH's `pluginMarket` service to serve plugin details from the local cache. A major DSH upgrade that changes that service may require a plugin update.

## Configure the Discover page

This plugin only serves the local index; it does not automatically replace the index sources already configured on DSH's Discover page. After enabling it, add the local index there:

1. Open **Plugins → Discover** in DSH.
2. Open the index-source settings and add `http://127.0.0.1:37921/index.json`.
3. If this plugin chose a different port, replace `37921` with the actual listening port.
4. Wait for the index to load. The source shows available entries first and continues updating as upstream index sources finish.

You can also configure DSH's plugin market in the profile's `cordis.patch.yml`:

```yaml
- id: plugin-market
  name: "@deepseek-ai/dsh-plugin-market"
  config:
    indexes:
      - http://127.0.0.1:37921/index.json
```

The order of `indexes` is the order shown in Discover's source selector; place the local source first to prefer it.

## Plugin configuration

The `sources` here are the upstream market indexes that this plugin aggregates, not the local index URL configured for DSH Discover.

Configuration lives in `config.json` next to `index.js`, and can be overridden through `config` in the profile's `cordis.patch.yml`.

```json
{
  "port": 37921,
  "timeoutMs": 15000,
  "detailTimeoutMs": 12000,
  "iconTimeoutMs": 12000,
  "npmCanonical": ["@everos-ai/dsh-plugin"],
  "sources": [
    {
      "name": "dsh.so-top-rank",
      "url": "https://cdn.dsh.so/market/top-rank.json"
    }
  ]
}
```

- `port`: local HTTP port; if busy, the plugin automatically tries the next available port.
- `timeoutMs`: timeout for one index-source request (default `15000`).
- `detailTimeoutMs`: README fetch timeout (default `12000`).
- `iconTimeoutMs`: icon fetch timeout (default `12000`).
- `npmCanonical`: package names whose metadata must come from npm, useful for correcting wrong versions or sources in an index.
- `sources`: array of index sources with `name` and `url`; plain URL strings are also accepted; duplicate URLs are ignored.
- `rawMirrors` (optional): overrides the default raw GitHub mirror list.

## Local endpoints

The server listens on `127.0.0.1` only:

- `GET /index.json`: aggregated, deduplicated market index.
- `GET /index.json?refresh=1`: refresh the index immediately.
- `GET /detail/<plugin>`: Markdown README.
- `GET /icon/<plugin>`: icon bytes, or `404` when unavailable.
- `GET /health`: health status.
- `GET /stats`: index-source load statistics.
- `GET /refresh`: trigger a refresh and wait for it to finish.

URL-encode `@`, `/`, and other special characters in plugin names, for example:

```
http://127.0.0.1:37921/detail/%40everos-ai%2Fdsh-plugin
```

## How it works

1. A background worker fetches index sources in order with bounded concurrency.
2. After each source, results are merged with stable ordering: existing plugins are updated in place and new ones are appended.
3. The plugin invalidates DSH's cached copy of the local index and emits `plugin-market/changed` and `plugin-manager/changed` so Discover reloads the current list.
4. Through Cordis's `pluginMarket` service, `readEntryDetail` is wrapped to return the locally cached README first.
5. Icons are cached independently and queued in batches; ordinary icon work pauses while details are loaded.

## Known limitations

- Market indexes come from third-party sources configured by the user; plugin metadata, download links, and safety remain the responsibility of those sources.
- When no real icon exists, the owner's avatar is used as a fallback; if that also fails, a `404` lets DSH show its default icon.
- Some mirrors may rate-limit or time out; requests are switched or briefly cooled down automatically.
- This plugin does not bypass DSH installation confirmation or security policies.

## Support

If this plugin is useful to you, you can support development and API costs by scanning the WeChat QR code below.

![WeChat donation QR code](wx.jpg)

## 中文

见 [README.zh-CN.md](README.zh-CN.md).
