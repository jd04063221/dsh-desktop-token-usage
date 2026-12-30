# dsh-desktop-token-usage

[English](https://github.com/jd04063221/dsh-desktop-token-usage/blob/main/README.md) | 中文 | [繁體中文（臺灣）](https://github.com/jd04063221/dsh-desktop-token-usage/blob/main/translations/README-zh-TW.md) | [繁體中文（香港）](https://github.com/jd04063221/dsh-desktop-token-usage/blob/main/translations/README-zh-HK.md) | [Deutsch](https://github.com/jd04063221/dsh-desktop-token-usage/blob/main/translations/README-de.md) | [Français](https://github.com/jd04063221/dsh-desktop-token-usage/blob/main/translations/README-fr.md) | [Español](https://github.com/jd04063221/dsh-desktop-token-usage/blob/main/translations/README-es.md) | [Italiano](https://github.com/jd04063221/dsh-desktop-token-usage/blob/main/translations/README-it.md) | [日本語](https://github.com/jd04063221/dsh-desktop-token-usage/blob/main/translations/README-ja.md) | [한국어](https://github.com/jd04063221/dsh-desktop-token-usage/blob/main/translations/README-ko.md)

一个**完全离线**的 DSH（DeepSeek Harness）token 用量统计插件。

- **Host 半边**扫描 `$DSH_HOME/sessions/**/session.vN.jsonl.zstd`，折叠出真实的 token 用量；
- **Client 半边**在左侧栏底部挂一张用量卡片，点开后在中央面板打开看板：
  时间范围与来源筛选、6 张统计卡、一行「配置窗口」、活跃热力图、
  按天 Token 趋势（token 堆叠柱上叠加缓存命中率曲线，右侧标真实百分比，纵轴按统计期最小值/最大值留 10% 余量）、模型用量环形图与列表。

卡片与看板那一行「配置窗口」显示哪几段时间由**插件配置**决定（默认关闭两个窗口）：
在 **设置 → 插件 → Token 用量** 里可以分别打开「最近 N 小时」（0-23）与「最近 N 天」（1-30）两个窗口；
两个都关掉时两处都退回成一个累计块。
这两个窗口按本地墙钟时间回溯，**刻意不跟随看板的来源筛选**——所以它们单独占一行，而不是混在跟随筛选的统计卡里。
同一张设置页还能选**统计口径**（按模型 / 按供应商 / 都统计；都统计时趋势区与「用量拆分」各出现一个可切换 chip）
与**配色方案**（primer / cvd / muted 三套，浅色与深色跟随 **DSH 自己的明暗开关** `body[data-ds-dark-theme]`，
所以看板不会和外壳不一致）。

侧边栏底部是一条横向行，与注册在那里的其他插件共用，而它们**全都**声明了 `width: 100%`，因此谁也挤不进去
（实测：没有干预时本插件的卡片只有 105.2px 宽）。卡片于是把那一行**变成纵向列**
（`[class*="_footerActions"]:has(.dtu-footCard)`：用类名后缀加 `:has()` 定位，不依赖 DSH 的哈希类名，
也不会碰到祖先元素），这样席位里每个插件都能拿到它按整行写的那一行，本插件卡片铺满 256px。
用 `flex-direction` 而不是 `flex-wrap`：外壳会给每个槽位包一层 `display: contents` 元素，
直接子代选择器匹配不到席位；而列容器上的 `flex-wrap` 是「另起一列」，反而会把卡片挤到邻居右边。
这需要 `:has()`，见下方兼容性表。

不联网、不上报、不调用任何 API：所有数字都来自本机已有的会话日志。

## 界面截图

用本插件**自己的组件**渲染，数据是**示例数据**：截图由 [`scripts/render-shots.mjs`](../scripts/render-shots.mjs)
（真实 `client.js` + 真实 CSS，接一个假 Host）与 [`scripts/render-shots.py`](../scripts/render-shots.py)
（无头 Chrome）离线生成，不涉及任何会话日志、路径或账号信息。先是浅色，再是深色。截图统一用中文渲染（第一个脚本
加 `--locale <id>` 可换语言），十种语言的 README 共用同一组图。

![看板·浅色](../assets/dashboard-light.png)

6 张统计卡、「配置窗口」一行、活跃热力图、按天 Token 趋势（命中率曲线叠加在柱上）、模型用量拆分。

![看板·深色](../assets/dashboard-dark.png)

同一张看板的深色主题——三套配色各自都有浅色与深色两份。

| 活跃热力图 | 按天趋势 |
|---|---|
| ![活跃热力图](../assets/heatmap-light.png) | ![按天趋势](../assets/trend-light.png) |

| 侧边栏卡片 | 插件页（设置） |
|---|---|
| ![侧边栏卡片](../assets/sidebar-dark.png) | ![设置页](../assets/settings-light.png) |

侧边栏底部那张卡片显示两个「配置窗口」，点它打开上面的看板；插件页里配置窗口跨度、统计口径与配色方案。

## 兼容性与测试环境

**已在 DSH Desktop 0.1.7-rc.2、0.2.0-rc.2、0.2.1-rc.2、0.3.0-rc.1、0.4.0-rc.1 与 0.4.0-rc.2 上完整验证，并针对 0.2.0-rc.1 做了兼容性核对。**

| 项目 | 实测环境 |
|---|---|
| DSH | Desktop `0.1.7-rc.2`、`0.2.0-rc.2`、`0.2.1-rc.2`、`0.3.0-rc.1`、`0.4.0-rc.1` 与 `0.4.0-rc.2`（完整验证）、`0.2.0-rc.1`（兼容性核对） |
| 内置运行时 | Electron 44 / Chromium 152 / Node 24.18.1（把席位改成纵向列需要 `:has()`，Chrome 105+；配色跟随明暗需要 `light-dark()`，Chrome 123+） |
| 操作系统 | Windows 11 专业版，build 26200，AMD64 |
| Node（跑测试用） | v25.2.1、v26.7.0 |

验证范围不止"能装上"：插件激活到 `fiberPhase: active`、侧边栏卡片与中央看板渲染、插件页自带配置卡可读可写、
浏览器 → Host 的 Remote 调用打通，以及与 DSH 自身投影缓存的数字逐字段对拍一致。

`0.2.0-rc.1` 采用的是**结构性核对**而非再跑一遍完整验证：把本插件涉及的所有已发布包与 `0.1.7-rc.2` 逐文件对比——
`dsh-plugin-manager` 完全一致；`dsh-client-ui-sidebar`、`dsh-client-ui-layout`、`dsh-client-ui-cordis`
只有版本号字符串、一行埋点和标题栏 CSS 的差异。`sidebar.footer.action` 槽的契约与其 `{ wide }` owner props 未变，
本插件 import 的包名（`dsh-api-remotes`、`dsh-client-ui-layout`、`dsh-client-ui-sidebar`）也都保持。
另有一次在 `0.2.0-rc.1` 上的手工试用，看板与 Remote 调用正常；`0.2.0-rc.2` 则在本插件自己的开发机上跑了完整验证：激活到 `fiberPhase: active`、侧边栏卡片与中央看板发出真实的 Remote 调用（`calls.json`）、`boot.json` 里生效的窗口与 profile 一致。

针对 `0.3.0-rc.1` 的核对是拿该版本自己的包跑的：[`scripts/dsh-compat.mjs`](../scripts/dsh-compat.mjs)
用它自己的编码器写出会话日志，再用它的 `tokenUsage` 投影折叠（VERDICT PASS）；本插件注册进的每一处接缝，
也都在它随包发布的源码里逐一读过：`sidebar.footer.action`（list，`id` + `order`）、
`plugins.bundle.config`（以包名为键）、`main`（按 key 索引）、`ctx.remote.$mount` 的贡献校验、
`layout.selectPanel` 及其对未注册面板的拒绝、locale 服务的 `register(namespace, dictionaries)` 形式，以及
`configEditor.configuration()` / `edit()`。这些契约一条都没变。变的是执行力度：DSH 只评估插件自己的
`engines.dsh`，范围不接纳当前运行 Host 的行会被拒掉，于是在 `0.3.0-rc.1` 上 `^0.1.7-rc.2 || ^0.2.0-rc.1`
虽然代码能跑，仍会在 profile 组装时被关掉。本版本扩展了声明的范围。

针对 `0.4.0-rc.1` 的核对同样拿该版本自己的包进行：[`scripts/dsh-compat.mjs`](../scripts/dsh-compat.mjs) 用它自己的编码器写出会话日志并用 `tokenUsage` 投影折叠（VERDICT PASS）。本插件注册进的槽位契约——`sidebar.footer.action`（仍是 `{ wide }`、`id` + `order`）、`plugins.bundle.config` 与 `main`——在该版本的槽位目录中没有变化，`layout.selectPanel`、locale 服务的 `register(namespace, dictionaries)`、`ctx.remote.$mount` 的贡献校验与 Typert 注册表也保持不变。发生变化的是 Cordis：关联服务键改用 `:` 而不是 `.`（`remote:<namespace>`，属性访问仍是 `ctx.remote.<namespace>`），运行时仍会静默归一化带点的写法。因此客户端同时注入 `remote:dshUsage` 与旧的 `remote.dshUsage`，哪个先解析成功就由哪个绑定命名空间。实机验证在 `0.4.0-rc.1` 的 Web Host 上完成：插件成功激活，侧边栏卡片渲染出真实的会话数据，点击后打开看板，浏览器 → Host 的 Remote 调用记录在 `calls.json` 中。`engines.dsh` 现已包含 `^0.4.0-rc.1`。

针对 `0.4.0-rc.2` 的核对同样进行：[`scripts/dsh-compat.mjs`](../scripts/dsh-compat.mjs) 用该版本自己的编码器与 `tokenUsage` 投影运行（VERDICT PASS），其兼容性预检接受已声明的 `^0.4.0-rc.1` 范围（该范围已覆盖 0.4.0 的所有预发布版）。与 `0.4.0-rc.1` 的发布源码对比，只有侧栏/布局的 Windows 标题栏 CSS 以及无关的 chat、conversation、sidebar-right 与文件操作包有改动；本插件注册的槽位契约（`sidebar.footer.action` 仍是 `{ wide }`、`id` + `order`，以及 `plugins.bundle.config`、`main`）、`layout.selectPanel`、locale 服务、`ctx.remote.$mount` 校验与 Typert 注册表均未变化。实机核对在开发机的 DSH Desktop `0.4.0-rc.2` 上完成：已加载安装的 `0.1.10` 插件，`boot.json` 记录了激活，`calls.json` 记录了卡片发出的浏览器 → Host 用量调用。插件代码无需改动。

DSH 的兼容性预检会在该行挂载之前读取插件清单。只要 `engines.dsh` 存在，它就只按这一个字段判断——没有声明 peer
范围并不等于放行——范围不接纳当前运行的 Host 时，该行会被禁用（`Plugin … is incompatible with dsh …`），
直到授予精确版本的豁免。因此 `engines.dsh` 声明为 `^0.1.7-rc.2 || ^0.2.0-rc.1 || ^0.3.0-rc.1 || ^0.4.0-rc.1`：
正好是本插件验证过的那些 Host。它仍然没有声明任何 `@deepseek-ai/dsh*` 的 peer dependency。

**上表之外的版本未测试。** 更早的 DSH 未必有本插件用到的 `plugins.bundle.config` 槽与 `configEditor` 服务
（缺了配置卡，配置只能手改 profile patch）；比 `0.4.0-rc.2` 更新的版本还没验证过。

## 写入磁盘的内容

插件只读会话日志，写入则全部发生在一个自己的目录里：`$DSH_HOME/cache/dsh-desktop-token-usage/`。
不会在会话日志旁边写任何东西，不会在 `$DSH_HOME` 的其他位置创建、修改或删除任何文件，也从不访问网络。

| 该目录下的文件 | 由谁写 | 用途 | 如何关闭 |
|---|---|---|---|
| `sessions-index.json` | `lib/session-usage.js` | 按会话的折叠缓存，避免热调用重新扫描每个 `session.vN.jsonl.zstd` | 直接删掉，下次调用会自动重建 |
| `calls.json` | `index.js` | 诊断：最近 20 次 Remote 调用 | `DSH_TOKEN_USAGE_DIAG=0` |
| `boot.json` | `index.js` | 诊断：fiber 最近一次被 apply 的时间 | `DSH_TOKEN_USAGE_DIAG=0` |

两处写入都是**原子**的：先写同目录的 `<name>.<pid>.tmp`，再 rename 覆盖目标——于是并发读取者永远看不到半截文件，
被杀死的进程也不会留下截断的文件。索引上限 800 条（超出丢最旧，需要时重新扫描），
崩溃遗留的 `.tmp` 会在下次写入时清掉。

## 安装

本仓库是一个 DSH bundle（`package.json` 声明了 `dsh.bundle.patch` 与 `dsh.client`）。用官方入口安装即可，
不需要手改 profile 文件。本包已发布到 npm 官方源，所以直接写包名即可——管理器会到注册表上解析它并装进当前
profile：

```
plugin_manager  action: install_bundle  target: dsh-desktop-token-usage
```

想改为从本地目录安装（例如跑 `main` 上尚未发布的版本），把 `install_bundle` 指向本目录的绝对路径即可。

```
plugin_manager  action: install_bundle  target: <本目录的绝对路径>
```

因为本包依赖 `@deepseek-ai/schemastery`（官方 Config 卡片需要的 schema 库），而 `install_bundle` 对本地目录
采用 `link:` 安装、**不会**为被链接的包装依赖，所以先在本仓库里装一次：

```
npm install            # 只装 dev/运行依赖，不联网获取任何数据
```

### 改完代码后：客户端热更新，Host 需要重启

| 改了哪半边 | 怎么生效 |
|---|---|
| `client.js`（界面） | 浏览器端的模块快照按 mtime/size 变更后由 HMR 推给页面；没生效就硬刷新一次页面（Ctrl/Cmd+Shift+R） |
| `index.js` / `lib/*`（Host） | **必须重启 DSH**：重新启用条目只会重挂 fiber，不会重新导入已缓存的 JS 模块代。同理，新增/修改 `Config` 字段也要重启才会出现在设置里 |

判断当前跑的是哪一版：看 `$DSH_HOME/cache/dsh-desktop-token-usage/boot.json` 是否存在、`windows` 是否符合预期。

卸载：`plugin_manager action: remove_bundle target: dsh-desktop-token-usage`。

> 包名与插件**行 id** 是两个东西：行 id 是 `dsh-desktop-token-usage`（profile 里配置覆盖的锚点），
> 包名是 `dsh-desktop-token-usage`。卸载/安装用包名，改配置用行 id。

## 使用

1. 看**左侧栏底部**、Settings 上方那张卡片：按配置显示各窗口的输入/输出量与缓存命中率；
2. 点它 → 中央面板打开看板；
3. 看板顶部可按**时间范围**（最近 7/14/30/90 天、全部、自定义）与**来源**筛选，右下角有刷新按钮。

筛选与汇总都在 Host 完成：每次改动都会重新向 Host 请求一次聚合结果（Host 侧有按文件 mtime+size 的索引缓存，
热调用在百毫秒级）。卡片每 5 分钟静默刷新一次——小时窗口本来就随时间滑动，即使没有新的用量也应该更新。

### 活跃热力图怎么读

- 是**日历**（周一对齐、近 53 周），带**月份**与**星期**坐标；格子分摊卡片宽度、随之伸缩并保持正方形（11px 是参考尺寸）；
- 色阶取**非零日的四分位**，而不是"当日 ÷ 最大值"——后者只要有一天特别大，其余就全被压成同一档灰；
- 顶部可切换 **Tokens / 轮次**；默认选**有数据天数更多**的那一维（导入历史较多的机器上 token 很少，
  默认按 token 画会几乎是空网格）；
- 它**跟随来源筛选，但不受时间范围影响**：日历被筛成 7 天，就是"一年网格里亮 7 格"，那正是热力图不该有的样子。

## 本地化

看板**跟随 DSH 自身的语言设置**，插件不提供语言选择器：在 DSH 里改语言，看板立即跟着切换，无需刷新。

- `en` 与 `zh` 是 DSH 内置语言，本插件为两者都提供了字典；
- 以下语言包注册进 DSH 的语言目录，因此会出现在 DSH 自己的语言选择器里：`zh-TW`（臺灣正體）、`zh-HK`（香港繁體）、
  `de`、`fr`、`es`、`it`、`ja`、`ko`。其余六个代码 `pt-BR`、`ru`、`vi`、`th`、`id`、`ar`（RTL）设计已定稿、
  尚未实现，见 [设计稿](../docs/superpowers/specs/2026-10-01-i18n-design.md)；
- 文案放在 `locales/<id>.json`，一种语言一个扁平文件，由 `node scripts/build-dicts.mjs` 生成进 `client.js`。
  生成块**不要手改**：过期时 `npm test` 会失败；
- 数字、百分比、日期、星期与月份名、复数形式全部来自 `Intl`，因此千分位写法不同、用 `萬`/`億` 而非 `K`/`M`/`B`、
  或需要复数的语言都能正确显示；
- `translations/README-<id>.md` 与 `translations/CHANGELOG-<id>.md` 提供这十种语言的同款文档，留在仓库里供 GitHub 阅读；npm 只显示
  `README.md`。

## 配置项

在 **插件 → Token 用量** 页里编辑（侧边栏 `Plugins` 入口 → Token 用量）：页面中部由插件自己渲染一张卡片——
小时与天数的两个输入框、统计口径与配色方案两个下拉框，以及保存按钮。

DSH **不会**从 `Config` schema 自动生成编辑器——自己带配置的插件必须把表单渲染到
`plugins.bundle.config` 槽（按包名寻址）。本插件就是这么做的：保存时调用官方 `configEditor`，
值最终落在 profile 的 `cordis.patch.yml` 里，所以也可以直接在那里写：

```yaml
- id: dsh-desktop-token-usage
  disabled: false
  config:
    hours: 6
    days: 7
```

| 键 | 默认 | 说明 |
|---|---|---|
| `hours` | `0` | 看板「配置窗口」里最近多少小时的用量（0-23）。`0` = 关闭这个窗口 |
| `days` | `0` | 看板「配置窗口」里最近多少天的用量（1-30）。`0` = 关闭这个窗口 |

两个都关（默认）时卡片显示累计值，与没有这两个参数之前一样。窗口按**本地时间**取整到小时：
「最近 6 小时」= 从 6 小时前的整点开始算。

保存后**立即生效**：Cordis 的 `fiber.update()` 会重启这个插件的 fiber，`apply` 会带着新配置再跑一次
（所以每次改值不需要重启 DSH）；表单保存后会自动重新读取配置并刷新卡片。


## 数据口径

这一节很重要——数字的含义完全由 DSH 的日志语义决定。

| 指标 | 口径 |
|---|---|
| Tokens 用量 | `未缓存输入 + 输出 + 缓存读取 + 缓存写入` |
| **输入量**（卡片） | `未缓存输入 + 缓存读取`——即 provider 实际收到的全部提示词 token |
| **输出量**（卡片） | `usage.outputTokens`（`reasoningTokens` 是它的**子集**，绝不重复计入） |
| 未缓存输入 | `usage.inputTokens`——**provider 原生字段里它就是「未命中缓存」的那部分**，DSH 自己的投影把它重命名为 `uncachedInputTokens` |
| 缓存读取 / 写入 | `usage.cacheReadTokens` / `usage.cacheWriteTokens` |
| 平均缓存命中率 | `缓存读取 ÷ (缓存读取 + 未缓存输入 + 缓存写入)`——未命中侧含缓存写入 |
| 请求数量 | 结算后的模型调用次数（见下面的「折叠」） |
| 完成轮次 | `turn/end` 事件数 |
| 活跃天数 | 有 token 或轮次的本地日期数（按**本地时区**，不是 UTC） |
| 按模型分组 | 取模型 id 的**最后一段**：同一个模型，`commandcode` 报成 `deepseek/deepseek-v4.1-flash`，`opencode-go` 报成 `deepseek-v4.1-flash`，两者合成一行；按供应商分组仍把两家分开 |

**折叠语义（容易算错的地方）**：同一条 `(turn, step)` 内后一条 usage 会**替换**前一条——流式数字被最终
结算覆盖；只有 `llm/retry-started` 关掉槽位之后，重试的另一次调用才**累加**。所以「总量 = 所有 usage 求和」
是错的，必须折叠。本插件的折叠逻辑与 `dsh-token-meter` 的 `tokenUsage` 投影逐行对应，并有测试对拍。

### 来源筛选为什么只有三项

DSH 0.1.7-rc.2 的会话日志里**没有**「客户端来源」字段：`SessionHeader` 只有
`version/id/createdAt/cwd/parentSession/isSeeded/origin/delegationDepth/agentPreset`，而 `origin` 唯一取值是
`'subagent'`。桌面端与网页端在本地数据上无法区分。因此看板只提供**可由本地信号推导**的三项：

| 标签 | 判定依据 |
|---|---|
| 桌面·网页 | 存在真实用户轮次（`user/message` 且 `source.kind ∈ {user, user-approval}`）且带 `source.rpcId` |
| 命令行·机器人 | 有真实用户轮次但**没有** `rpcId`（headless / SDK / ACP / 机器人等无客户端驱动） |
| 子代理 | `header.origin === 'subagent'` 或 `delegationDepth > 0` |

没有任何用户轮次的会话（例如只跑过斜杠命令）计入「全部」，不单列。

## 已知限制

- **首次聚合较慢**：约 150 个会话文件、9 万+ 条记录，冷启动约 3–4 秒；之后按文件指纹增量，热调用百毫秒级。
  缓存写在 `$DSH_HOME/cache/dsh-desktop-token-usage/sessions-index.json`，删掉它只会让下次变慢。
- **导入的历史会话可能用量为 0**：如果历史会话是导入的（例如 reasonix 迁移），其 usage 字段确实全为 0，
  这是有效数据，不是缺失，本插件不会回退去估算。
- **只翻译了十种语言**：看板跟随 DSH 的语言设置，但并非 DSH 能设的每种语言都有译文；
  上面「本地化」一节列出了仍缺的六种。
- **窗口取整到小时**：日志里没有分钟级分桶，所以「最近 1 小时」按整点对齐。
- **卡片刷新有延迟**：没有 Host→Client 的推送通道，卡片靠 5 分钟定时静默刷新；刚改完配置或刚想立刻更新时，
  点一下卡片打开看板再点「刷新」即可。

## 验证状态

已完成的验证（详见 `docs/DESIGN.md` 的「验证证据」一节）：

- 折叠结果与 **DSH 自己的投影缓存**逐字段一致（`session-5964a5d3-*`：`286650 / 182633 / 43826560 / 0`）；
- 日与模型两个维度的汇总都能重新加总回总量，按天/按小时的毫秒区间能精确划分总量；
- 卡片窗口汇总：每个窗口只能小于等于累计值、输入输出拆分的恒等式、参数越界（`hours=99`/`days=-3`）被夹紧；
- `Config` schema 用 Standard Schema 接口验证：默认 0/0，`hours=24`、`days=31` 被拒；
- Host 描述符与 Client contribution 在测试里**逐字段对拍**，参数编解码器接受浏览器实际会发的值；
- 客户端两半在无浏览器环境下用假 React/DOM 渲染通过（含卡片窗口行与累计回退两种形态），样式注入与卸载有断言；
- 安装后 `include:dsh-desktop-token-usage` 的 `fiberPhase` 为 `active`，`sidebar.footer.action` 与 `main` 里都出现
  `dsh-desktop-token-usage`（`active: true`）；
- 浏览器 → Host 的 RPC 已被证明打通（Host 侧索引在页面调用后被重写）。

**已确认 / 仍需你确认**：

1. **Host 侧配置链路已实测通过**：`Config.listConfigs` 对本插件报 `status: schema`
   （`id: include:dsh-desktop-token-usage`、`name` 为包名）；重启 fiber 后 `boot.json` 的 `windows`
   等于 profile 里配的 `{hours:5, days:1}`——读配置与经 `configEditor` 写回都在作用域名下正常工作。
2. **客户端仍需硬刷新页面**（Ctrl/Cmd+Shift+R）：插件页中部那张配置卡由客户端注册
   （`plugins.bundle.config` 以**包名**为键），要加载新客户端模块才会挂上。
3. **Host 模块代仍需一次重启**：Node 按解析后的 realpath 缓存 ESM，改文件、甚至改包名都不会
   重新导入——实测 `import('dsh-desktop-token-usage') === import('dsh-desktop-token-usage')` 是同一个
   模块实例。所以热力图依赖的 `payload.heatmap` 等新 Host 代码，只能靠重启加载；在此之前客户端
   会走"缺 `heatmap`"的回退。
4. 看板（含重做后的热力图）的视觉需要你肉眼确认——本环境无浏览器控制。

### 出问题时先看哪里

`$DSH_HOME/cache/dsh-desktop-token-usage/` 下有两个自诊断文件：

- `boot.json`：Host 激活链路（`appliedAt`/`injectedAt`/`providedAt`/`registeredAt`）与生效的 `windows`，
  有 `error` 就说明卡在哪一步。每次 `apply` 都会重写它，所以 `appliedAt` 是 fiber 最近一次重挂的时间；
  但**它不能证明当前跑的是最新代码**——改文件不会重新导入模块，只有重启才会。
- `calls.json`：最近 20 次看板请求（筛选条件、窗口、会话数、总 token、耗时）。
  **有记录说明浏览器→Host 的链路是通的；没有记录不能单独证明链路不通**（文件缺失也可能是被删过），
  要结合 `boot.json` 一起看；确实从未出现过记录时，多半是客户端模块没加载 —— **硬刷新页面**
  （Ctrl/Cmd+Shift+R）。

另外，`Config.listConfigs` 的 `status` 直接告诉你当前 fiber 的模块有没有导出 `Config`：
`absent` = 旧模块代（插件页不会有配置卡）；`schema` = 已识别到 schemastery schema（本插件属于这种）。
注意 `schema` 只说明**能被校验**，配置界面仍由插件自己渲染到插件页（见上面「配置项」一节），
DSH 不会从 schema 自动生成表单。
客户端旧于 Host 也会出问题——所以客户端在拿不到 `card` 字段时会**回退到累计值**，不会停在"正在读取"。

## 开发

```
npm install     # 装 @deepseek-ai/schemastery（link 安装不会为被链接的包装依赖）
npm test        # node --test：聚合黄金对拍 + 窗口汇总 + 客户端无浏览器冒烟测试
```

测试也会跑 `apply`，所以它写诊断文件时会自动指向临时目录（`DSH_TOKEN_USAGE_DIAG_DIR`），
不会覆盖你在 `$DSH_HOME/cache/dsh-desktop-token-usage/` 下要排查的那两个文件。

目录：

```
index.js                     Host 半边：Config（schemastery）+ 注册用量 Remote 服务
client.js                    Client 半边：窗口 __ModuleLoader__ 工厂 + 看板与侧边栏入口
lib/session-usage.js         纯 Node 聚合：多帧 zstd 读取、折叠、按小时分桶、窗口汇总、索引缓存
test/session-usage.test.mjs  聚合、毫秒区间、卡片窗口、日历、Config schema、Remote 服务
test/client-smoke.test.mjs   客户端工厂 / 槽位注册 / 两半 wire 契约对拍 / 渲染
docs/DESIGN.md               设计、数据契约、踩过的坑与验证证据
docs/research/               前期调研记录与可复用的会话日志探针脚本
CHANGELOG.md                 版本变更记录（含提交索引）
translations/                其余九种语言的 README 与 CHANGELOG（本文件在其中）
```

文档提供十种语言：英文为默认（`README.md` / `CHANGELOG.md`），其余每种语言各有自己的 `translations/README-<id>.md` /
`translations/CHANGELOG-<id>.md`，十份文档由各自第 3 行的语言切换条互链。

## License

[MITNC-1.0](../LICENSE) (MIT + NO CLAUDE)
