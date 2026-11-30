# AGENTS.md — stock-analysis 项目指令（AI 代理必读）

**项目**：Tauri 2 + Vue 3 + Rust 的 A 股/港股桌面分析工具（行情：腾讯/东财/同花顺 · AI：DeepSeek · 图表：lightweight-charts）。

本文件是每次会话自动注入的**短索引**：只放开工顺序、铁律与导航；细节一律以 `PROJECT.md`（唯一真源）为准。

## 开工顺序

1. 先完整读 `PROJECT.md`——架构、数据流、命令表、本地历史库、回测口径、Skills 与设计约束。
2. 改动 Rust 命令 / composable / skill / 文件增删后，同步更新 `PROJECT.md`（§7.9）。
3. 改 AI 提示词时三处都要动：`src/prompts/system-prompt.md`（模板）、`src/composables/aiContext.js`（填充 + `MARKET_RULES`/`buildSearchPolicy`）、`src/skills/*.js`（各段），改完同步 `PROJECT.md` §3.4。

## 页面呈现规范

**规则：避免不必要的辅助标签与说明文案，让页面布局本身发挥解释作用。**

- 不写无信息量的修饰性文案，如"温馨提示""说明""备注""如下所示""此处为""请注意"等前缀，以及仅复述标题的副标题
- 用布局承担解释：分组、层级、间距、对齐、留白与视觉权重即可表达从属关系和操作优先级，不需要再用文字标注"这里是主操作""此处为筛选区"
- 同一信息只表达一次：标题已说明的不再加副标题，placeholder 已说明的不再补提示文字，字段含义、单位、必填与格式交由控件自身能力（placeholder、后缀单位、校验提示、禁用态）承载
- 仅在用户无法自行推断时才补文字：陌生概念、非直觉交互、不可逆操作的风险、数据口径与统计范围
- 判定标准：删掉这段文字后页面依然能被正确理解，说明它是冗余的，必须删除

## 硬性约定（违反即出 bug，细则见 `PROJECT.md` §7）

- **GBK**：腾讯接口返回 GBK，Rust 端必须 `encoding_rs::GBK.decode()`（`tencent.rs`）
- **竞态**：切换股票的异步请求必须带请求序号（`requestSeq`）或代际守卫（`streamGeneration`），旧响应一律丢弃；项目内没有通用 fetcher 封装
- **XSS / 传输安全**：`marked.parse` 输出必须经 `DOMPurify.sanitize` 才能 `v-html`，外部数据先转义；reqwest 禁止 `danger_accept_invalid_certs`
- **股票代码**：A 股 6 位 / 港股 5 位 / 北交所 43|82|83|87|88|92 开头；外部来源（问财）代码必须剥离 `.SH/.SZ/.BJ` 后缀；「代码→市场」只走 `src/utils/market.js`（`inferMarket`/`isHKCode`/`isBJCode`）
- **AI 数据真实性**：行情/资金/财务数值必须来自工具返回，禁止模型编造
- **市场判定唯一入口**：盘中/交易日只走 `src/utils/marketTime.js`；涨跌停幅度只走 `src/utils/limit.js`（按代码判板块，**ST 与所属板块一致、不要传名称**）
- **盘后固定价格交易**：15:05–15:30（沪深全部 A 股，北交所/港股不开放）按**当日收盘价**成交、不加滑点，判定只走 `marketTime.getAfterHoursStatus`；`getMarketStatus().state` 保持 `post`（别动 `isTradingHours`），下单必须用真实代码当下重判；成交落 `trades[].session`，UI 必须写明「不模拟时间优先排队、未成交部分 15:30 作废」（§7.35）
- **刷新失败保留旧数据**：不清空已有数据（仅换标的/换周期时清空），置 `stale=true` 交 `src/components/DataFreshness.vue` 标注
- **窗口不可见必降频**：隐藏信号 = `document.visibilitychange` + Rust `main-window-hidden`/`main-window-shown`；新增轮询一律走 `src/utils/refreshInterval.js`（`effectiveInterval` / `onIntervalModeChange`）
- **本地历史库是旁路**：`db.rs` 的 `record_*` 只 eprintln，绝不向命令层返错；新埋点写 `db.rs` + 命令转发，前端走 `src/utils/history.js`；Rust 命令碰 DB/本地文件必须走 `commands.rs` 的 `blocking()`（`spawn_blocking`），不得在 async 体里直接锁 DB
- **回测口径**：`useSignalBacktest` 只回测日线级规则（T+0/量价陷阱等日内信号依赖分时，无法用日 K 回测）；UI/文档必须标注「非重叠交易 + 固定持有期 + 样本 <10 笔仅供参考」；持有期 1/3/5/10/20/30 日，排序与阅读一律用**超额（相对买入持有基准）**和 **Wilson 95% 下界**，禁止只拿裸胜率下结论（§7.19）
- **K 线周期口径**：`klineData` 为全应用共享且可切周期（m5/m15/m30/m60/day/week/month），消费它的计算与提示词必须带上周期、标签口径取自 `src/utils/klinePeriod.js`，禁止硬编码「日K / 5 日均线」；只吃日K的逻辑（T+0 趋势、MACD 背离）走 `src/utils/klineCache.js` 取日K，取不到就跳过并披露
- **筹码口径**：筹码分布是成交量按价格分布的估算，换手率衰减**仅日K + 取到换手率**时启用（`chipOptionsFromQuote`，衰减系数默认 1）；未启用时 UI（`ChipDistribution.vue`）与 AI 注入（`aiContext.js`）必须按 `chipData.decayed` 标「未做换手率衰减」，禁止无标注展示筹码峰/获利比例

## 构建与验证

- 前端：`pnpm build`（PowerShell 下 stderr 误报 exit 1 属正常，以 `✓ built` 为准）；单测 `pnpm test`（`node --test scripts/`）
- 后端：`cd src-tauri && cargo check`（需 **Rust ≥ 1.85**）；单测 `pnpm test:rust`（`cargo test`）
- CI：`.github/workflows/ci.yml` 跑 build + 前端单测 + cargo test，**新增纯函数（金融计算/代码转换/解析）必须补一条单测**
- 依赖已全量缓存，可离线构建；`src-tauri/.cargo/config.toml` 的 USTC 镜像勿删。网络/代理与 `vite.config.js` 调优说明见 `PROJECT.md` §6

## 导航（文件全景见 `PROJECT.md` §1）

前端入口 `src/App.vue`（窗口/定时器/跨窗口联动）+ `src/components/`；数据加载 `src/composables/useXxx.js` → 命令层 `src-tauri/src/commands.rs` → `src-tauri/src/api/*.rs`；本地历史库 `src-tauri/src/db.rs`；AI 提示词 `src/prompts/system-prompt.md` + `src/composables/aiContext.js` + `src/skills/`。
