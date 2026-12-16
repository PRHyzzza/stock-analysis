use serde::{Deserialize, Serialize};

/// 个股行情数据 (from Tencent API)
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct StockQuote {
    pub code: String,
    pub name: String,
    pub price: f64,
    pub prev_close: f64,
    pub open: f64,
    pub volume: f64,       // 成交量（手）
    pub turnover: f64,     // 成交额（万）
    pub change: f64,
    pub change_pct: f64,
    pub high: f64,
    pub low: f64,
    pub turnover_rate: f64, // 换手率
    pub pe: f64,           // 市盈率
    pub amplitude: f64,    // 振幅
    pub float_cap: f64,    // 流通市值（亿元；A 股 [44]，港股不适用置 0）
    pub total_cap: f64,    // 总市值（亿元；A 股 [45]，港股置 0）
    pub volume_ratio: f64, // 量比（A 股 [49]；港股置 0）
}

/// 股票搜索结果
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct SearchResult {
    pub code: String,
    pub name: String,
    pub market: String, // "SH" / "SZ" / "HK"
}

/// 大盘指数数据
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct MarketIndex {
    pub code: String,
    pub name: String,
    pub price: f64,
    pub change: f64,
    pub change_pct: f64,
}

/// 版本更新信息
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub current: String,   // 当前版本
    pub latest: String,    // 最新版本
    pub url: String,       // Release 页面 URL
    pub has_update: bool,  // 是否有新版本
}

/// 分时数据条目
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct IntradayItem {
    pub time: String,    // HH:mm
    pub price: f64,
    pub avg_price: f64,  // 简单均价
    pub volume: f64,     // 成交量（手）
    pub turnover: f64,   // 成交额（元）
    pub vwap: f64,       // VWAP 累计加权均价
}

/// 分时完整数据
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct IntradayData {
    pub items: Vec<IntradayItem>,
    pub pre_close: f64,
    pub date: String,
}

/// K 线数据条目
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct KlineItem {
    pub date: String,
    pub open: f64,
    pub close: f64,
    pub high: f64,
    pub low: f64,
    pub volume: f64,
    pub turnover: f64,
}

/// 个股资金流向数据（全部分档净流入 + 占比）
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct MoneyFlow {
    pub main_net_inflow: f64,     // 主力净流入（万元）
    pub main_net_pct: f64,        // 主力净占比 (%)
    pub super_large_net: f64,     // 超大单净流入（万元）
    pub super_large_pct: f64,     // 超大单净占比 (%)
    pub large_net: f64,           // 大单净流入（万元）
    pub large_pct: f64,           // 大单净占比 (%)
    pub medium_net: f64,          // 中单净流入（万元）
    pub medium_pct: f64,          // 中单净占比 (%)
    pub small_net: f64,           // 小单净流入（万元）
    pub small_pct: f64,           // 小单净占比 (%)
}

/// 单日资金流向历史条目（东方财富 daykline，单位：万元）
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct MoneyFlowHistoryItem {
    pub date: String,             // 交易日 YYYY-MM-DD
    pub main_net_inflow: f64,     // 主力净流入（万元）
    pub super_large_net: f64,     // 超大单净流入（万元）
    pub large_net: f64,           // 大单净流入（万元）
    pub medium_net: f64,          // 中单净流入（万元）
    pub small_net: f64,           // 小单净流入（万元）
    pub close: f64,               // 收盘价
}

/// 热榜股票条目
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct HotStockItem {
    pub code: String,
    pub name: String,
    pub rate: String,            // 热度值
    pub rise_and_fall: f64,      // 涨跌幅
    pub hot_rank_chg: i64,       // 排名变化
    pub order: i64,              // 排名序号
    pub market: i64,             // 市场标识 17=SH, 33=SZ
    pub tags: Vec<String>,       // 概念标签
    pub popularity_tag: String,  // 人气标签
}

/// 热榜数据
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct HotListData {
    pub stock_list: Vec<HotStockItem>,
}

// ── 短线情绪 / 题材（同花顺 special-data + 同花顺指数）──────

/// 市场情绪温度计（涨停强度）
///
/// 只做**短线环境描述**：封板率 / 涨跌停家数 / 连板高度 / 题材热度。
/// 全部来自同花顺当日数据，字段缺失一律保留 `None`，不用 0 冒充（0 跌停与「没拿到」是两件事）。
#[derive(Debug, Serialize, Deserialize, Clone, Default)]
pub struct MarketSentiment {
    pub trade_date: String,          // 归属交易日 YYYY-MM-DD
    pub fetched_at: i64,             // 数据就绪时间（毫秒）
    pub seal_rate: Option<f64>,      // 封板率（0-1 小数）
    pub limit_up: i64,               // 封板家数
    pub touched: i64,                // 触板家数（封板率的基数）
    pub open_count: i64,             // 炸板家数
    pub limit_down: Option<i64>,     // 跌停家数（拉取失败时为 None，不写 0）
    pub max_board: i64,              // 当日最高连板数
    pub boards: Vec<BoardLevelItem>, // 连板档位分布
    pub themes: Vec<ThemeItem>,      // 涨停原因题材热度（Top N）
}

/// 连板档位（一板/二板/…/五板以上）
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct BoardLevelItem {
    pub level: String,                // one / two / three / four / five_plus
    pub count: i64,                   // 家数
    pub promotion_rate: Option<f64>,  // 晋级率（0-1；one 档为 None）
}

/// 题材热度项（涨停原因分组计数）
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ThemeItem {
    pub name: String,
    pub count: i64,
}

/// 单日「日期 + 收盘/点位」序列项（用于跨市场走势对比，如恒指 vs 美元兑人民币）
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DateClose {
    /// YYYY-MM-DD
    pub date: String,
    pub close: f64,
}

/// 美元指数 vs 恒生指数 对比序列（两条独立日线，对齐在前端做）
#[derive(Debug, Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct CompareSeries {
    /// 恒生指数日线（收盘点位，升序）
    pub hsi: Vec<DateClose>,
    /// 美元指数日线（美联储广义贸易加权美元指数 DTWEXBGS，升序）
    pub usd: Vec<DateClose>,
    /// 数据就绪时间（毫秒）
    pub fetched_at: i64,
}

/// 写入本地历史库的提醒事件（通知成功发送后回传）
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AlertEventInput {
    pub code: String,
    #[serde(default)]
    pub kind: String, // watchlist / ma / price
    #[serde(default)]
    pub message: String,
    #[serde(default)]
    pub price: f64,
    #[serde(default)]
    pub target: f64, // 触发目标价（无则 0）
}

/// 本地历史库概况
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DbStats {
    pub path: String,
    pub size_bytes: u64,
    pub quote_rows: i64,
    pub quote_codes: i64,
    pub quote_first_date: String,
    pub quote_last_date: String,
    pub kline_rows: i64,
    pub kline_codes: i64,
    pub kline_first_date: String,
    pub kline_last_date: String,
    pub money_rows: i64,
    pub alert_rows: i64,
    pub watchlist_rows: i64,
    /// 各事件表的今日（UTC+8）条数，用于区分「累计」与「今天真的发生过」
    #[serde(default)]
    pub alert_rows_today: i64,
    /// 提醒事件按（代码/日期/类型）去重后的条数；alert_event 不去重落库，仅按行数展示会夸大触发次数
    #[serde(default)]
    pub alert_rows_distinct: i64,
    /// alert_event 的日期覆盖范围（YYYY-MM-DD，无数据为空串）
    #[serde(default)]
    pub alert_first_date: String,
    #[serde(default)]
    pub alert_last_date: String,
}

/// 本地库中某个周期、某只代码的 K 线概况（一目选股扫描的候选池条目）
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct KlineCodeInfo {
    pub code: String,
    /// 该代码在库内的 K 线根数
    pub bars: i64,
    pub first_date: String,
    pub last_date: String,
    /// 库内最近一次行情快照的名称（可能为空：从未刷到过该票）
    #[serde(default)]
    pub name: String,
}


// ── 短线事件（连板天梯）──────────────

/// 连板梯队（近 30 个交易日）
#[derive(Debug, Serialize, Deserialize, Clone, Default)]
pub struct LimitUpLadder {
    pub fetched_at: i64,
    /// 窗口内交易日，按接口返回顺序（新 → 旧）
    pub dates: Vec<String>,
    pub days: Vec<LadderDay>,
}

/// 某个交易日的连板矩阵
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct LadderDay {
    pub date: String,
    pub stocks: Vec<LadderStock>,
}

/// 连板矩阵里的单只票
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct LadderStock {
    pub code: String,
    pub name: String,
    /// 连板数（2 板及以上）
    pub board_num: i64,
    /// 次一交易日是否继续封板（晋级）；最近交易日没有次日参考，为 None
    pub seal_nextday: Option<bool>,
}

/// 全市场日 K dump 导入结果
#[derive(Debug, Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct MarketDumpSummary {
    /// 入库的股票数
    pub codes: i64,
    /// 入库的日 K 根数
    pub rows: i64,
    /// 最早 / 最晚交易日（YYYY-MM-DD）
    pub first_date: String,
    pub last_date: String,
}

/// 全市场 dump 同步进度（Tauri 事件 `market-dump-progress`）
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct MarketDumpProgress {
    /// `download`（下载 Parquet）/ `import`（复权后写库）
    pub phase: String,
    pub done: u64,
    pub total: u64,
}

// ── 同花顺扩展数据（异动解读 / 龙虎榜 / 财务 / 板块 / 公告资讯 / 集合竞价 / 热榜 / 复权）──

/// 个股异动解读条目
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AnomalyItem {
    pub code: String,
    pub name: String,
    /// 异动标签（大涨 / 跌停 等）
    pub tag: String,
    pub keywords: Vec<String>,
    pub content: String,
}

/// 龙虎榜个股条目
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DragonTigerStock {
    pub code: String,
    pub name: String,
    /// 涨跌幅（百分数原值，已由上游小数比例换算）
    pub change_pct: f64,
    /// 净买入额（元）
    pub net_value: f64,
    /// 净买占比（百分数原值）
    pub net_rate_pct: f64,
    pub buy_value: f64,
    pub sell_value: f64,
    pub range_days: i64,
    pub hot_rank: Option<i64>,
    pub org_net_value: Option<f64>,
    pub org_net_rate_pct: Option<f64>,
    pub org_buy_num: Option<i64>,
    pub org_sell_num: Option<i64>,
    pub hot_money_net_value: Option<f64>,
    pub concepts: Vec<String>,
    pub limit_reason: String,
}

/// 游资席位聚合
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct HotMoneySeat {
    pub name: String,
    pub buying: Option<f64>,
    pub stocks: Vec<DragonTigerStock>,
}

/// 龙虎榜榜单
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DragonTigerData {
    pub trade_date: String,
    pub board_type: String,
    pub stock_count: i64,
    pub stocks: Vec<DragonTigerStock>,
    pub hot_money: Vec<HotMoneySeat>,
}

/// 估值快照条目
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ValuationItem {
    pub code: String,
    pub name: String,
    pub pe_ttm: Option<f64>,
    pub pe_mrq: Option<f64>,
    pub pb_mrq: Option<f64>,
    pub ps_ttm: Option<f64>,
    pub pcf_ttm: Option<f64>,
}

/// 财务指标明细
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FinancialIndicatorItem {
    pub id: String,
    pub name: String,
    /// `%` / `次` / `倍` / 空串
    pub unit: String,
    pub value: Option<f64>,
}

/// 财务能力分组
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FinancialAbility {
    pub ability: String,
    pub label: String,
    pub indicators: Vec<FinancialIndicatorItem>,
}

/// 财务指标（报告期 + 五类能力）
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FinancialIndicators {
    pub code: String,
    pub report: String,
    pub abilities: Vec<FinancialAbility>,
}

/// 同花顺板块（行业/概念/地域/特色）
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SectorItem {
    pub thscode: String,
    pub name: String,
    /// industry / cn_concept / region / tszs
    pub kind: String,
}

/// 个股所属板块分组
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct StockSectors {
    pub code: String,
    pub sectors: Vec<SectorItem>,
}

/// 板块行情条目（同花顺指数目录 + 行情快照；快照缺失时价格字段为 0）
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SectorBoardItem {
    pub thscode: String,
    pub name: String,
    /// industry / cn_concept / region / tszs
    pub kind: String,
    pub last_price: f64,
    pub change_pct: f64,
    pub open: f64,
    pub high: f64,
    pub low: f64,
    pub prev_close: f64,
    pub volume: f64,
    /// 成交额（元）
    pub turnover: f64,
    /// 主力净流入（元；东财行业/概念板块按名称匹配，未匹配或源不可用为 None）
    pub main_net_inflow: Option<f64>,
    /// 量比（当日成交量 / 近 5 日均量；盘中按已开盘时间折算）
    pub volume_ratio: Option<f64>,
    /// 当日涨停成分股数量（同花顺涨停池；取不到为 None）
    pub limit_up_count: Option<u32>,
}

/// 板块成分股条目
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SectorConstituent {
    pub code: String,
    pub name: String,
}

/// 公告列表条目
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct NoticeItem {
    pub seq: String,
    pub title: String,
    pub date: String,
    pub url: String,
}

/// 公告解读条目
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct NoticeSummaryItem {
    pub title: String,
    pub content: String,
}

/// 公告详情与解读
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct NoticeDetail {
    pub seq: String,
    pub title: String,
    pub report_period: Option<String>,
    pub summary: Vec<NoticeSummaryItem>,
}

/// 个股资讯条目
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct NewsItem {
    pub title: String,
    pub source: String,
    pub summary: String,
    /// `YYYY-MM-DD HH:mm`（东八区）
    pub time: String,
    pub url: String,
}

/// 集合竞价快照条目
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AuctionItem {
    pub code: String,
    pub name: String,
    pub auction_price: f64,
    /// 竞价涨跌幅（百分数原值）
    pub auction_pct: f64,
    pub auction_volume: f64,
    pub auction_amount: f64,
    pub auction_unmatched: Option<f64>,
    pub auction_turnover_pct: Option<f64>,
    pub auction_yesterday_ratio_pct: Option<f64>,
    pub auction_volume_ratio: Option<f64>,
    pub pre_close_price: f64,
    pub open_price: f64,
    pub last_price: f64,
}

/// 集合竞价机会条目
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AuctionOpportunity {
    pub code: String,
    pub name: String,
    pub warn_name: String,
    /// `YYYY-MM-DD HH:mm`（东八区）
    pub time: String,
    pub bid_price: Option<f64>,
    /// 竞价涨跌幅（百分数原值）
    pub bid_change_pct: Option<f64>,
    pub bid_amount: Option<f64>,
    pub grade: String,
}

/// 严重异动 / 重点监控记录
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AbnormalMonitorItem {
    pub code: String,
    pub name: String,
    pub label: String,
    pub start_date: String,
    pub end_date: String,
}

/// 热股排名走势点位（rank 越小越靠前）
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct HotRankPoint {
    pub date: String,
    pub rank: i64,
}

/// 历史热股榜条目
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct HotRankItem {
    pub code: String,
    pub name: String,
    pub rank: i64,
}

/// 分红送转事件（用于 K 线除权标记）
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DividendEvent {
    pub date: String,
    pub dividend_per_share: f64,
    pub bonus_per_share: f64,
    pub allotment_ratio: f64,
    pub allotment_price: f64,
}
