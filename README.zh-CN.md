# dsh-index-dedupe

一个 DeepSeek Harness（DSH）插件：聚合多个插件市场索引，去重后以本地 HTTP 服务提供给 DSH，并加速插件详情（README）和图标加载。

## 功能

- 聚合并去重多个市场索引源，支持增量加载：某个源先返回就先显示。
- 每个源加载完成后自动触发 Discover 列表刷新，不重载页面，已有插件保持原顺序。
- 本地详情接口 `/detail/<插件名>`：优先读取仓库 README，支持 `HEAD`、子目录、`README.zh-CN.md` 等回退。
- README 读取失败时，返回可点击的镜像链接，避免详情页空白。
- 本地图标接口 `/icon/<插件名>`：综合使用索引图标、npm `package.json` 图标、仓库常见图标路径和作者头像。
- 图标按批次加载：同一批请求按出现顺序处理，间隔超过 1.5 秒视为新批次并优先；进入详情时优先加载当前图标。
- 读取 README 时暂停普通图标请求，切换详情时丢弃旧图标任务。
- 兼容性标记：调用 DSH 自带兼容判断，在所有版本都不兼容的插件卡片上显示“不兼容”标签。
- 网络回退：对 GitHub 原始文件请求进行镜像回退，并对限流源做短时间冷却。

## 安装


安装后，在 DSH 插件设置中启用并重启 DSH：

```bash
pnpm add dsh-index-dedupe
```

> 本插件依赖 DSH 的 `pluginMarket` 服务来接管发现页详情读取；DSH 大版本升级后如该服务接口变化，可能需要更新本插件。

## 配置发现页

本插件只会启动本地索引服务，不会自动替换 DSH 已配置的发现页索引源。安装启用后，需要在发现页把本地索引加入索引源：

1. 打开 DSH 的 **插件 → 发现**。
2. 打开索引源设置，新增 `http://127.0.0.1:37921/index.json`。
3. 如果本插件使用了其他端口，请把地址中的 `37921` 换成实际监听端口。
4. 等待索引加载；该源会先显示已完成的索引，并随着各上游源加载继续更新。

也可以在 profile 的 `cordis.patch.yml` 中配置 DSH 插件市场：

```yaml
- id: plugin-market
  name: "@deepseek-ai/dsh-plugin-market"
  config:
    indexes:
      - http://127.0.0.1:37921/index.json
```

`indexes` 的顺序就是发现页源选择器中的顺序，放在最前面即可优先显示。

## 插件配置

这里的 `sources` 是本插件要聚合的上游市场索引源，不是 DSH 发现页要读取的本地索引地址。

配置位于 `index.js` 同目录的 `config.json`，也可以在 profile 的 `cordis.patch.yml` 中用 `config` 覆盖。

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

- `port`：本地 HTTP 服务监听端口；端口被占用时会自动向后查找可用端口。
- `timeoutMs`：单个索引源请求超时，默认 `15000`。
- `detailTimeoutMs`：README 读取超时，默认 `12000`。
- `iconTimeoutMs`：图标读取超时，默认 `12000`。
- `npmCanonical`：强制以 npm 元数据为准的包名列表，用于修正索引中错误的版本或来源。
- `sources`：索引源数组，每项包含 `name` 和 `url`；兼容纯 URL 字符串；相同 URL 会自动去重。
- `rawMirrors`（可选）：覆盖默认的 raw GitHub 镜像列表。

## 本地接口

启动后服务只监听 `127.0.0.1`：

- `GET /index.json`：聚合去重后的市场索引。
- `GET /index.json?refresh=1`：立即刷新索引。
- `GET /detail/<插件名>`：返回 Markdown 格式的 README。
- `GET /icon/<插件名>`：返回图标二进制；找不到时返回 `404`。
- `GET /health`：健康状态。
- `GET /stats`：索引源加载情况。
- `GET /refresh`：触发刷新并等待完成。

插件名中的 `@`、`/` 等字符需要 URL 编码，例如：

```
http://127.0.0.1:37921/detail/%40everos-ai%2Fdsh-plugin
```

## 工作原理

1. 后台 worker 按顺序拉取索引源，限制同时加载的源数量。
2. 每完成一个源就合并结果并稳定排序：已有插件原位更新，新插件追加到末尾。
3. 清除 DSH 插件市场对本地索引的缓存，并发送 `plugin-market/changed` 与 `plugin-manager/changed` 事件，让发现页重新读取当前列表。
4. 通过 Cordis 的 `pluginMarket` 服务接管 `readEntryDetail`，优先返回本地 README。
5. 图标独立缓存、按批次排队；读取详情时暂停普通图标任务。

## 已知限制

- 市场索引来自用户配置的第三方来源，插件信息、下载地址和安全性由对应来源负责。
- 图标找不到真实资源时会使用作者头像兜底；仍找不到时返回 404，由 DSH 使用默认图标。
- 部分镜像可能限流或超时，请求会自动切换或短暂冷却。
- 本插件不会绕过 DSH 的安装确认或安全策略。

## 支持开发

如果这个插件对你有帮助，可以通过微信扫码赞赏，用于补贴 API 与维护成本。

![微信赞赏码](wx.jpg)

## English

See [README.md](README.md).
