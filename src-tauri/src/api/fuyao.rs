/// 同花顺 Fuyao 官方数据 API（REST）
///
/// 覆盖范围（有 API Key 时优先走这里）：
/// - 标的检索 `/api/meta/tickers/search`：返回规范 thscode / ticker / name / exchange，
///   替代腾讯的联想搜索（代码与名称更权威，且能区分沪深北）
/// - 历史日 K `/api/a-share/prices/historical`：前复权、最长 10 年、带真实成交额；
///   周/月 K 由日 K 本地聚合（官方仅提供 `1d`）
/// - 热榜 `/api/a-share/special-data/hot-stock-list`：官方榜单，替代抓 10jqka 页面
/// - 短线情绪 `/api/a-share/special-data/limit-up-statistics` + `limit-up-pool` + `limit-down-pool`：
///   封板率 / 涨跌停家数 / 连板高度 / 涨停原因题材词频（超短线唯一可用的「环境温度」）
/// - 连板天梯 `/api/a-share/special-data/limit-up-ladder`：近 30 交易日连板梯队
/// - 交易日历见 `calendar.rs`（同一个 Key）
///
/// 刻意**不做**的（官方能力不足或明确不对外，替换会降级）：
/// - 实时行情快照：Fuyao 快照没有 `name` / 换手率 / PE / 振幅，而本项目行情卡与 AI 上下文都要这些字段
/// - 分时、分钟 K：官方 K 线仅 `1d`，分钟与分时仍走腾讯
/// - 主力资金：官方文档明确「当前不作为端外接入入口」
/// - 指数行情：本项目指数走腾讯批量接口，字段齐全
///
/// 单位约定（与腾讯路径保持一致，勿在两处各写一套）：
/// - `KlineItem.volume`：手（Fuyao 返回股，÷100）
/// - `KlineItem.turnover`：恒为 0（腾讯日 K 无该字段，全项目按 `volume×close` 兜底，不在此处悄悄改成元）
/// - 失败一律返回可读中文错误，调用方负责降级到腾讯
use crate::types::{
    AbnormalMonitorItem, AnomalyItem, AuctionItem, AuctionOpportunity, BoardLevelItem,
    DividendEvent, DragonTigerData, DragonTigerStock, FinancialAbility, FinancialIndicatorItem,
    FinancialIndicators, HotListData, HotMoneySeat, HotRankItem, HotRankPoint, HotStockItem,
    KlineItem, LadderDay, LadderStock, LimitUpLadder, MarketSentiment, NewsItem, NoticeDetail,
    NoticeItem, NoticeSummaryItem, SearchResult, SectorBoardItem, SectorConstituent, SectorItem,
    StockSectors, ThemeItem, ValuationItem,
};
use futures_util::StreamExt;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

/// Fuyao API 基础地址
pub(crate) const BASE: &str = "https://fuyao.aicubes.cn";
/// 一天的毫秒数
const MS_DAY: i64 = 86_400_000;

// ── 代码与 thscode ─────────────────────────────────────

/// 6 位 A 股代码 → Fuyao thscode（带交易所后缀）
///
/// 规则与 `utils/market.js` / `utils/limit.js` 保持一致：
/// 43/82/83/87/88/92 → BJ；6/9 → SH；其余 → SZ。港股（5 位）与非法输入返回 None。
/// 入参允许带 `sh/sz/bj` 前缀或 `.SH/.SZ/.BJ` 后缀（外部来源常见）。
pub fn to_thscode(code: &str) -> Option<String> {
    let raw = code.trim();
    let stripped = raw
        .trim_start_matches(|c: char| c.is_ascii_alphabetic())
        .trim_start_matches('.');
    let digits = stripped.split('.').next().unwrap_or(stripped).trim();
    if digits.len() != 6 || !digits.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let suffix = if matches!(&digits[..2], "43" | "82" | "83" | "87" | "88" | "92") {
        "BJ"
    } else if digits.starts_with('6') || digits.starts_with('9') {
        "SH"
    } else {
        "SZ"
    };
    Some(format!("{}.{}", digits, suffix))
}

/// thscode → 6 位 ticker（去掉交易所后缀）
pub fn ticker_of(thscode: &str) -> &str {
    thscode.split('.').next().unwrap_or(thscode)
}

/// 交易所后缀 → 热榜里的市场标识（17=SH / 33=SZ；北交所官方榜单不出现，统一 0）
fn market_id(exchange: &str) -> i64 {
    match exchange {
        "SH" => 17,
        "SZ" => 33,
        _ => 0,
    }
}

// ── 时间 ──────────────────────────────────────────────

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 毫秒时间戳 → `YYYY-MM-DD`（按 Asia/Shanghai，UTC+8）
pub fn date_from_ms(ms: i64) -> String {
    let (y, m, d) = civil_from_days((ms + 8 * 3_600_000).div_euclid(MS_DAY));
    format!("{:04}-{:02}-{:02}", y, m, d)
}

/// Howard Hinnant civil_from_days：日数 → (年, 月, 日)
fn civil_from_days(z: i64) -> (i32, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y } as i32, m, d)
}

/// (年, 月, 日) → 距 1970-01-01 的自然日数
fn days_from_civil(y: i32, m: u32, d: u32) -> i64 {
    let y = y as i64 - if m <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let mp = if m > 2 { m - 3 } else { m + 9 } as u64;
    let doy = (153 * mp + 2) / 5 + d as u64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe as i64 - 719_468
}

/// `YYYY-MM-DD` → 自然日数（非法返回 None）
fn parse_date(date: &str) -> Option<i64> {
    let mut it = date.split('-');
    let y: i32 = it.next()?.parse().ok()?;
    let m: u32 = it.next()?.parse().ok()?;
    let d: u32 = it.next()?.parse().ok()?;
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    Some(days_from_civil(y, m, d))
}

/// 周一为 0 的星期序号（1970-01-01 是周四）
fn weekday_mon0(days: i64) -> i64 {
    (days + 3).rem_euclid(7)
}

// ── HTTP ──────────────────────────────────────────────

/// 业务错误码 → 可读中文（与 `calendar.rs` 的口径一致）
pub(crate) fn map_code(code: i64, msg: &str, what: &str) -> String {
    match code {
        2001 => "[NO_API_KEY] 同花顺 API Key 缺失或无效，请在「设置」里填写".to_string(),
        2003 => "[INVALID_KEY] 同花顺 API Key 无该接口权限".to_string(),
        4001 => "[RATE_LIMITED] 同花顺接口触发限流，请稍后重试".to_string(),
        1001 | 1002 | 1003 | 1004 => format!("{}参数不合法(code={}): {}", what, code, msg),
        _ => format!("{}接口返回 code={}: {}", what, code, msg),
    }
}

/// GET 一个 Fuyao 接口并解出 `data`
async fn fetch_data(path_query: &str, api_key: &str, what: &str) -> Result<Value, String> {
    let client = super::build_http_client()?;
    let url = format!("{}{}", BASE, path_query);
    let resp = client
        .get(&url)
        .header("X-api-key", api_key)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| format!("请求{}失败: {}", what, e))?;

    // 统一入口：先校状态码再解析，避免 WAF 的 HTML 被误报成 JSON 解析失败
    let body = super::read_json(resp, what).await?;
    let code = body["code"].as_i64().unwrap_or(-1);
    if code != 0 {
        let msg = body["message"].as_str().unwrap_or("");
        return Err(map_code(code, msg, what));
    }
    Ok(body["data"].clone())
}

fn num(v: &Value) -> f64 {
    v.as_f64().or_else(|| v.as_str().and_then(|s| s.parse().ok())).unwrap_or(0.0)
}

// ── 标的检索 ──────────────────────────────────────────

/// 解析检索结果（纯函数，便于单测）
fn parse_search(data: &Value) -> Vec<SearchResult> {
    data["item"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|it| {
                    let ticker = it["ticker"].as_str()?.trim();
                    let exchange = it["exchange"].as_str().unwrap_or("").trim();
                    if ticker.len() != 6 || exchange.is_empty() {
                        return None;
                    }
                    Some(SearchResult {
                        code: ticker.to_string(),
                        name: it["name"].as_str().unwrap_or("").to_string(),
                        market: exchange.to_string(),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// 按关键词检索 A 股（走官方 ticker search）
pub async fn fetch_search(keyword: &str, api_key: &str, limit: u32) -> Result<Vec<SearchResult>, String> {
    let q: String = url::form_urlencoded::byte_serialize(keyword.trim().as_bytes()).collect();
    let limit = limit.clamp(1, 50);
    let data = fetch_data(
        &format!(
            "/api/meta/tickers/search?q={}&asset_type=a-share&limit={}",
            q, limit
        ),
        api_key,
        "标的检索",
    )
    .await?;
    Ok(parse_search(&data))
}

// ── 历史 K 线 ─────────────────────────────────────────

/// 解析日 K（纯函数）：volume 股 → 手，turnover 恒 0（见文件头单位约定）
fn parse_bars(data: &Value) -> Vec<KlineItem> {
    let mut bars: Vec<KlineItem> = data["item"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|it| {
                    let ms = it["date_ms"].as_i64()?;
                    Some(KlineItem {
                        date: date_from_ms(ms),
                        open: num(&it["open_price"]),
                        close: num(&it["close_price"]),
                        high: num(&it["high_price"]),
                        low: num(&it["low_price"]),
                        volume: num(&it["volume"]) / 100.0,
                        turnover: 0.0,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    bars.sort_by(|a, b| a.date.cmp(&b.date));
    bars.dedup_by(|a, b| a.date == b.date);
    bars.retain(|b| b.close > 0.0);
    bars
}

/// 把日 K 聚合成周/月 K（纯函数）
///
/// - 周：按「周一日期」分组，取该周最后一个交易日作为 label（与腾讯周 K 的日期口径一致）
/// - 月：按自然月分组，取该月最后一个交易日作为 label
/// - open 取首根、close 取末根、high/low 取极值、volume 求和
pub fn aggregate(bars: &[KlineItem], period: &str) -> Vec<KlineItem> {
    if period != "week" && period != "month" {
        return bars.to_vec();
    }
    let mut out: Vec<(String, KlineItem)> = Vec::new();
    for bar in bars {
        let Some(days) = parse_date(&bar.date) else { continue };
        let key = if period == "week" {
            format!("w{}", days - weekday_mon0(days))
        } else {
            format!("m{}", &bar.date[..7.min(bar.date.len())])
        };
        match out.last_mut() {
            Some((k, agg)) if *k == key => {
                agg.high = agg.high.max(bar.high);
                agg.low = agg.low.min(bar.low);
                agg.close = bar.close;
                agg.volume += bar.volume;
                agg.turnover += bar.turnover;
                agg.date = bar.date.clone();
            }
            _ => {
                out.push((
                    key,
                    KlineItem {
                        date: bar.date.clone(),
                        open: bar.open,
                        close: bar.close,
                        high: bar.high,
                        low: bar.low,
                        volume: bar.volume,
                        turnover: bar.turnover,
                    },
                ));
            }
        }
    }
    out.into_iter().map(|(_, b)| b).collect()
}

/// 取多少天的窗口才够凑出 `limit` 根周/月 K（10 年封顶，符合官方限制）
fn window_days(period: &str, limit: u32) -> i64 {
    let l = limit.max(1) as i64;
    let d = match period {
        "week" => l * 7 + 14,
        "month" => l * 31 + 40,
        _ => l * 2 + 10,
    };
    d.min(3650)
}

/// 拉取日/周/月 K（前复权）
///
/// @param period 已由调用方归一化（day/week/month）
/// @param limit  期望返回的根数（靠尾部截断）
pub async fn fetch_kline(
    code: &str,
    period: &str,
    limit: u32,
    api_key: &str,
) -> Result<Vec<KlineItem>, String> {
    let thscode = to_thscode(code).ok_or_else(|| "同花顺 K 线仅支持 6 位 A 股代码".to_string())?;
    let end = now_ms();
    let start = end - window_days(period, limit) * MS_DAY;
    let data = fetch_data(
        &format!(
            "/api/a-share/prices/historical?thscode={}&interval=1d&start={}&end={}&adjust=forward",
            thscode, start, end
        ),
        api_key,
        "历史 K 线",
    )
    .await?;

    let daily = parse_bars(&data);
    if daily.is_empty() {
        return Err("同花顺 K 线数据为空".to_string());
    }
    let mut bars = aggregate(&daily, period);
    let keep = limit.max(1) as usize;
    if bars.len() > keep {
        bars = bars.split_off(bars.len() - keep);
    }
    Ok(bars)
}

// ── 热榜 ──────────────────────────────────────────────

/// 解析热榜（纯函数）
fn parse_hot(data: &Value) -> Vec<HotStockItem> {
    data["item"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|it| {
                    let thscode = it["thscode"].as_str().unwrap_or("");
                    let ticker = it["ticker"].as_str().unwrap_or_else(|| ticker_of(thscode));
                    if ticker.len() != 6 {
                        return None;
                    }
                    let exchange = thscode.split('.').nth(1).unwrap_or("");
                    Some(HotStockItem {
                        code: ticker.to_string(),
                        name: it["name"].as_str().unwrap_or("").to_string(),
                        rate: it["heat"].as_str().unwrap_or("0").to_string(),
                        // 涨跌幅由调用方用批量快照补齐；拿不到时保持 0 并在日志里说明
                        rise_and_fall: 0.0,
                        hot_rank_chg: it["rank_change"].as_i64().unwrap_or(0),
                        order: it["rank"].as_i64().unwrap_or(0),
                        market: market_id(exchange),
                        tags: Vec::new(),
                        popularity_tag: String::new(),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// 批量取涨跌幅（热榜补字段用；失败不影响榜单本身）
async fn fetch_change_map(codes: &[String], api_key: &str) -> Result<Vec<(String, f64)>, String> {
    if codes.is_empty() {
        return Ok(Vec::new());
    }
    let thscodes: Vec<String> = codes.iter().filter_map(|c| to_thscode(c)).collect();
    if thscodes.is_empty() {
        return Ok(Vec::new());
    }
    let data = fetch_data(
        &format!("/api/a-share/prices/snapshot?thscodes={}", thscodes.join(",")),
        api_key,
        "行情快照",
    )
    .await?;
    Ok(data["item"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|it| {
                    let ticker = it["ticker"].as_str()?.to_string();
                    Some((ticker, num(&it["price_change_ratio_pct"])))
                })
                .collect()
        })
        .unwrap_or_default())
}

/// 获取同花顺官方热榜（日榜），并用快照补齐涨跌幅
pub async fn fetch_hot_list(api_key: &str, limit: u32) -> Result<HotListData, String> {
    let limit = limit.clamp(1, 100);
    let data = fetch_data(
        &format!(
            "/api/a-share/special-data/hot-stock-list?period=day&limit={}",
            limit
        ),
        api_key,
        "热榜",
    )
    .await?;

    let mut items = parse_hot(&data);
    if items.is_empty() {
        return Err("同花顺热榜返回空列表".to_string());
    }
    fill_hot_changes(&mut items, api_key).await;
    Ok(HotListData { stock_list: items })
}

/// 批量快照补热榜/飙升榜涨跌幅（失败只记日志，保持 0）
async fn fill_hot_changes(items: &mut [HotStockItem], api_key: &str) {
    let codes: Vec<String> = items.iter().map(|i| i.code.clone()).collect();
    match fetch_change_map(&codes, api_key).await {
        Ok(map) => {
            for item in items.iter_mut() {
                if let Some((_, pct)) = map.iter().find(|(c, _)| *c == item.code) {
                    item.rise_and_fall = *pct;
                }
            }
        }
        // 涨跌幅是附加信息：拿不到就保持 0，榜单本身仍然可用
        Err(e) => eprintln!("[fuyao] 热榜涨跌幅补齐失败: {e}"),
    }
}

// ── 短线情绪 / 题材（special-data + 同花顺指数）────────
//
// 这几条接口是**短线/超短线**的核心输入，与日 K 打分互补：
// 日 K 说明「这票最近强不强」，情绪与题材说明「今天的钱往哪儿走」。
// 全部需要 Key；任何一条失败都只降级自己，不影响其它字段（缺失一律保留 None，不写 0）。

/// `YYYY-MM-DD` → 该日上海时区零点的毫秒戳（special-data 的 `date_ms` 要的就是这个）
fn date_to_ms(date: &str) -> Option<i64> {
    parse_date(date).map(|d| d * MS_DAY - 8 * 3_600_000)
}

/// 涨停原因 → 题材词（按常见分隔符拆开）
///
/// 上游 `limit_up_reason` 形如「存储芯片」「AI算力+液冷」「机器人、减速器」，
/// 直接按整串计数会把「同一题材的不同写法」拆散，所以先拆再统计。
/// 超过 12 个字的片段大概率是整句话而非题材名，直接丢弃（宁可少数，不要噪音）。
///
/// **实测（2026-11-05 盘中）**：涨停池里大量记录的 `limit_up_reason` 是「其它」——
/// 上游归因尚未完成时就用这个词占位。把它当题材统计会让 Top1 永远是「其它」，
/// 因此这里是硬过滤：占位词一律不计数，全天都对不齐时 `themes` 返回空，
/// 由前端如实显示「题材归因暂未就绪」，而不是编一个榜首出来。
fn split_themes(reason: &str) -> Vec<String> {
    const PLACEHOLDERS: [&str; 6] = ["其它", "其他", "无", "未知", "--", "暂未归因"];
    reason
        .split(|c: char| {
            matches!(
                c,
                '+' | '＋' | '、' | '/' | '，' | ',' | ';' | '；' | ' ' | '　' | '|' | '｜'
            )
        })
        .map(|s| s.trim())
        .filter(|s| !s.is_empty() && s.chars().count() <= 12)
        .filter(|s| !PLACEHOLDERS.contains(s))
        .map(|s| s.to_string())
        .collect()
}

/// 涨停池 → 题材热度 Top N（纯函数，便于单测）
///
/// 同一只票里重复出现的同一题材只计一次（避免一条 reason 写两遍把计数刷高）。
fn theme_heat(items: &[Value], top: usize) -> Vec<ThemeItem> {
    use std::collections::{HashMap, HashSet};
    let mut count: HashMap<String, i64> = HashMap::new();
    for it in items {
        let reason = it["limit_up_reason"].as_str().unwrap_or("").trim();
        if reason.is_empty() {
            continue;
        }
        let mut seen: HashSet<String> = HashSet::new();
        for theme in split_themes(reason) {
            if !seen.insert(theme.clone()) {
                continue;
            }
            *count.entry(theme).or_insert(0) += 1;
        }
    }
    let mut list: Vec<ThemeItem> = count
        .into_iter()
        .map(|(name, count)| ThemeItem { name, count })
        .collect();
    // 计数降序；同分按名称升序，保证同样输入永远同样顺序（前端缓存与快照对比才不会抖）
    list.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.name.cmp(&b.name)));
    list.truncate(top);
    list
}

/// 涨停统计 + 涨停池 → MarketSentiment（纯函数）
fn parse_sentiment(
    stats: &Value,
    pool_items: &[Value],
    limit_down: Option<i64>,
) -> MarketSentiment {
    let boards = stats["page_boards"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|b| {
                    Some(BoardLevelItem {
                        level: b["board_level"].as_str()?.to_string(),
                        count: b["stock_count"].as_i64().unwrap_or(0),
                        promotion_rate: b["promotion_rate"].as_f64(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    // 最高连板取池内 continue_day_cnt 的最大值；池按连板倒序返回，但这里不依赖排序
    let max_board = pool_items
        .iter()
        .map(|it| it["continue_day_cnt"].as_i64().unwrap_or(0))
        .max()
        .unwrap_or(0);

    MarketSentiment {
        trade_date: stats["trade_date"].as_str().unwrap_or("").to_string(),
        fetched_at: stats["timestamp"].as_i64().unwrap_or_else(now_ms),
        seal_rate: stats["seal_rate"].as_f64(),
        limit_up: stats["limit_up_stock_count"].as_i64().unwrap_or(0),
        touched: stats["touched_limit_up_stock_count"].as_i64().unwrap_or(0),
        open_count: stats["open_stock_count"].as_i64().unwrap_or(0),
        limit_down,
        max_board,
        boards,
        themes: theme_heat(pool_items, 8),
    }
}

/// 拉取当日市场情绪（涨停统计 + 涨停池题材 + 跌停家数）
///
/// 三次请求都是轻量的；前端按交易日 + 5 分钟缓存，不会每次打分都打接口。
pub async fn fetch_market_sentiment(
    date: Option<&str>,
    api_key: &str,
) -> Result<MarketSentiment, String> {
    let date = date
        .map(|d| d.trim().to_string())
        .filter(|d| !d.is_empty())
        .unwrap_or_else(|| date_from_ms(now_ms()));
    let ms = date_to_ms(&date).ok_or_else(|| format!("非法交易日: {}", date))?;

    let stats = fetch_data(
        &format!("/api/a-share/special-data/limit-up-statistics?date={}", date),
        api_key,
        "涨停统计",
    )
    .await?;

    // 涨停池：200 条上限覆盖绝大多数交易日，用来取最高连板与题材词频
    let pool = fetch_data(
        &format!(
            "/api/a-share/special-data/limit-up-pool?date_ms={}&page=1&size=200&sort_field=continue_day_cnt&sort_dir=desc",
            ms
        ),
        api_key,
        "涨停池",
    )
    .await?;
    let pool_items = pool["item"].as_array().cloned().unwrap_or_default();

    // 跌停家数：拿不到就保持 None——0 跌停和「没拿到」在情绪判断里是两回事
    let limit_down = match fetch_data(
        &format!(
            "/api/a-share/special-data/limit-down-pool?date_ms={}&page=1&size=1",
            ms
        ),
        api_key,
        "跌停池",
    )
    .await
    {
        Ok(v) => v["pagination"]["total"].as_i64(),
        Err(e) => {
            eprintln!("[fuyao] 跌停池降级（情绪仍可用）: {e}");
            None
        }
    };

    Ok(parse_sentiment(&stats, &pool_items, limit_down))
}

// ── 短线事件：连板天梯 ──────────────────
//
// 日 K 因子与短期收益基本无关，真正带信息量的是**事件**——连板晋级和二板接力是短线情绪最直接的可观察量。

/// 连板天梯的固定六档（上游缺档会补空数组）
const LADDER_KEYS: [&str; 6] = [
    "two_board",
    "three_board",
    "four_board",
    "five_board",
    "six_board",
    "seven_over",
];

/// 解析连板天梯（纯函数）
///
/// `seal_nextday` 是**次一交易日是否继续封板**，也是唯一能直接算晋级率的口径；
/// 最近一个交易日没有次日参考，该字段为 null——调用方统计时必须把 null 排除，
/// 否则会把「还没发生」当成「没晋级」，把晋级率系统性压低估。
fn parse_ladder(data: &Value) -> LimitUpLadder {
    let dates = data["window"]["date_list"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|d| d.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();

    let mut days: Vec<LadderDay> = Vec::new();
    for day in data["item"].as_array().cloned().unwrap_or_default() {
        let date = day["date"].as_str().unwrap_or("").to_string();
        if date.is_empty() {
            continue;
        }
        let mut stocks: Vec<LadderStock> = Vec::new();
        for key in LADDER_KEYS {
            for s in day["boards"][key].as_array().cloned().unwrap_or_default() {
                let code = s["ticker"].as_str().unwrap_or("");
                if code.is_empty() {
                    continue;
                }
                stocks.push(LadderStock {
                    code: code.to_string(),
                    name: s["name"].as_str().unwrap_or("").to_string(),
                    board_num: s["board_num"].as_i64().unwrap_or(0),
                    seal_nextday: s["seal_nextday"].as_bool(),
                });
            }
        }
        days.push(LadderDay { date, stocks });
    }

    LimitUpLadder {
        fetched_at: data["timestamp"].as_i64().unwrap_or_else(now_ms),
        dates,
        days,
    }
}

/// 拉取近 30 个交易日的连板梯队（一次请求返回整批，适合算晋级率）
pub async fn fetch_limit_up_ladder(api_key: &str) -> Result<LimitUpLadder, String> {
    let data = fetch_data(
        "/api/a-share/special-data/limit-up-ladder",
        api_key,
        "连板天梯",
    )
    .await?;
    Ok(parse_ladder(&data))
}

// —— 扩展数据（异动解读 / 龙虎榜 / 估值 / 财务 / 板块 / 资讯 / 竞价 / 热榜 / 复权）——

/// 数值字段：数字或数字字符串；null/空串一律 None
fn opt_num(v: &Value) -> Option<f64> {
    if v.is_null() {
        return None;
    }
    v.as_f64()
        .or_else(|| v.as_str().and_then(|s| s.trim().parse().ok()))
}

/// 毫秒时间戳 → `YYYY-MM-DD HH:mm`（Asia/Shanghai）
pub fn datetime_from_ms(ms: i64) -> String {
    let local = ms + 8 * 3_600_000;
    let days = local.div_euclid(MS_DAY);
    let rem = local.rem_euclid(MS_DAY);
    let (y, m, d) = civil_from_days(days);
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}",
        y,
        m,
        d,
        rem / 3_600_000,
        (rem % 3_600_000) / 60_000
    )
}

/// 裸码/带前后缀代码 → 去重后的 thscode 列表（最多 max 个）
pub fn thscodes_csv(codes: &[String], max: usize) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for c in codes {
        if let Some(t) = to_thscode(c) {
            if !out.contains(&t) {
                out.push(t);
                if out.len() >= max {
                    break;
                }
            }
        }
    }
    out
}

// —— 异动解读 ——

fn parse_anomaly(data: &Value) -> Vec<AnomalyItem> {
    data["item"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|it| {
                    let thscode = it["thscode"].as_str().unwrap_or("");
                    let code = ticker_of(thscode);
                    if code.len() != 6 {
                        return None;
                    }
                    let keywords = it["keyword_list"]
                        .as_array()
                        .map(|a| {
                            a.iter()
                                .filter_map(|k| k.as_str().map(String::from))
                                .collect()
                        })
                        .unwrap_or_default();
                    Some(AnomalyItem {
                        code: code.to_string(),
                        name: it["stock_name"].as_str().unwrap_or("").to_string(),
                        tag: it["tag_name"].as_str().unwrap_or("").to_string(),
                        keywords,
                        content: it["analysis_content"].as_str().unwrap_or("").to_string(),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// 当日个股异动解读：codes 为空取当日全部异动列表；否则按股票批量查（≤50 只）
pub async fn fetch_anomaly_analysis(
    codes: &[String],
    api_key: &str,
) -> Result<Vec<AnomalyItem>, String> {
    if codes.is_empty() {
        let data = fetch_data(
            "/api/a-share/special-data/anomaly-analysis-list",
            api_key,
            "异动解读",
        )
        .await?;
        return Ok(parse_anomaly(&data));
    }
    let list = thscodes_csv(codes, 50);
    if list.is_empty() {
        return Ok(Vec::new());
    }
    let data = fetch_data(
        &format!(
            "/api/a-share/special-data/anomaly-analysis-stock?thscodes={}",
            list.join(",")
        ),
        api_key,
        "异动解读",
    )
    .await?;
    Ok(parse_anomaly(&data))
}

// —— 龙虎榜 ——

fn parse_dragon_stock(it: &Value) -> Option<DragonTigerStock> {
    let ticker = it["ticker"]
        .as_str()
        .unwrap_or_else(|| ticker_of(it["thscode"].as_str().unwrap_or("")));
    if ticker.len() != 6 {
        return None;
    }
    let concepts = it["concept_list"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|c| c["name"].as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();
    // 游资席位行（hot_money_items[].rows[]）：净买额/占比取该席位口径
    let (net_value, net_rate) = match opt_num(&it["hot_money_item_net_value"]) {
        Some(v) => (
            v,
            opt_num(&it["hot_money_item_net_rate"]).unwrap_or_else(|| num(&it["net_rate"])),
        ),
        None => (num(&it["net_value"]), num(&it["net_rate"])),
    };
    Some(DragonTigerStock {
        code: ticker.to_string(),
        name: it["name"].as_str().unwrap_or("").to_string(),
        change_pct: num(&it["change"]) * 100.0,
        net_value,
        net_rate_pct: net_rate * 100.0,
        buy_value: num(&it["buy_value"]),
        sell_value: num(&it["sell_value"]),
        range_days: it["range_days"].as_i64().unwrap_or(0),
        hot_rank: it["hot_rank"].as_i64(),
        org_net_value: opt_num(&it["org_net_value"]),
        org_net_rate_pct: opt_num(&it["org_net_rate"]).map(|v| v * 100.0),
        org_buy_num: it["org_buy_num"].as_i64(),
        org_sell_num: it["org_sell_num"].as_i64(),
        hot_money_net_value: opt_num(&it["hot_money_net_value"])
            .or_else(|| opt_num(&it["hot_money_item_net_value"])),
        concepts,
        limit_reason: it["limit_reason"].as_str().unwrap_or("").to_string(),
    })
}

fn parse_dragon_tiger(data: &Value) -> DragonTigerData {
    let stocks: Vec<DragonTigerStock> = data["stock_items"]
        .as_array()
        .map(|arr| arr.iter().filter_map(parse_dragon_stock).collect())
        .unwrap_or_default();
    let hot_money: Vec<HotMoneySeat> = data["hot_money_items"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .map(|seat| HotMoneySeat {
                    name: seat["name"].as_str().unwrap_or("").to_string(),
                    buying: opt_num(&seat["buying"]),
                    stocks: seat["rows"]
                        .as_array()
                        .map(|rows| rows.iter().filter_map(parse_dragon_stock).collect())
                        .unwrap_or_default(),
                })
                .collect()
        })
        .unwrap_or_default();
    DragonTigerData {
        trade_date: data["trade_date"].as_str().unwrap_or("").to_string(),
        board_type: data["board_type"].as_str().unwrap_or("").to_string(),
        stock_count: data["stock_count"]
            .as_i64()
            .unwrap_or(stocks.len() as i64),
        stocks,
        hot_money,
    }
}

/// 龙虎榜榜单（board_type：all / org / hot_money；date 缺省取最近交易日）
pub async fn fetch_dragon_tiger(
    date: Option<&str>,
    board_type: Option<&str>,
    api_key: &str,
) -> Result<DragonTigerData, String> {
    let bt = match board_type.map(str::trim).filter(|s| !s.is_empty()) {
        None | Some("all") => "all",
        Some("org") => "org",
        Some("hot_money") => "hot_money",
        Some(x) => return Err(format!("非法龙虎榜类型: {}（仅 all/org/hot_money）", x)),
    };
    let mut q = format!(
        "/api/a-share/special-data/dragon-tiger-list?board_type={}",
        bt
    );
    if let Some(d) = date.map(str::trim).filter(|s| !s.is_empty()) {
        q.push_str(&format!("&date={}", d));
    }
    let data = fetch_data(&q, api_key, "龙虎榜").await?;
    Ok(parse_dragon_tiger(&data))
}

// —— 估值快照 ——

fn parse_valuations(data: &Value) -> Vec<ValuationItem> {
    data["item"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|it| {
                    let ticker = it["ticker"]
                        .as_str()
                        .unwrap_or_else(|| ticker_of(it["thscode"].as_str().unwrap_or("")));
                    if ticker.len() != 6 {
                        return None;
                    }
                    Some(ValuationItem {
                        code: ticker.to_string(),
                        name: it["name"].as_str().unwrap_or("").to_string(),
                        pe_ttm: opt_num(&it["pe_ttm"]),
                        pe_mrq: opt_num(&it["pe_mrq"]),
                        pb_mrq: opt_num(&it["pb_mrq"]),
                        ps_ttm: opt_num(&it["ps_ttm"]),
                        pcf_ttm: opt_num(&it["pcf_ttm"]),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// 批量估值快照（PE TTM/MRQ、PB、PS、PCF；每批 50 只）
pub async fn fetch_valuations(
    codes: &[String],
    api_key: &str,
) -> Result<Vec<ValuationItem>, String> {
    let all = thscodes_csv(codes, 500);
    if all.is_empty() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    for chunk in all.chunks(50) {
        let data = fetch_data(
            &format!(
                "/api/a-share/valuations/snapshot?thscodes={}",
                chunk.join(",")
            ),
            api_key,
            "估值快照",
        )
        .await?;
        out.extend(parse_valuations(&data));
    }
    Ok(out)
}

// —— 财务指标 ——

/// 默认报告期：`yyyy-1` 一季报 / `yyyy-2` 中报 / `yyyy-3` 三季报 / `yyyy-4` 年报
///
/// 按法定披露截止日近似：5-8 月最新为当年一季报；9-10 月最新为中报；
/// 11-12 月最新为三季报；1-4 月上一年的年报可能尚未全部披露，保守取上年三季报。
pub fn latest_report_period(today: &str) -> String {
    let mut it = today.split('-');
    let y: i32 = it.next().and_then(|s| s.parse().ok()).unwrap_or(2025);
    let m: u32 = it.next().and_then(|s| s.parse().ok()).unwrap_or(1);
    match m {
        1..=4 => format!("{}-3", y - 1),
        5..=8 => format!("{}-1", y),
        9..=10 => format!("{}-2", y),
        _ => format!("{}-3", y),
    }
}

fn ability_label(ability: &str) -> &'static str {
    match ability {
        "growth" => "成长能力",
        "profitability" => "盈利能力",
        "solvency" => "偿债能力",
        "operation" => "营运能力",
        "cash-flow" => "现金流",
        _ => "其他",
    }
}

/// 指标 ID → (中文名, 单位)
fn indicator_meta(id: &str) -> (String, &'static str) {
    match id {
        "total_assets_growth_ratio" => ("总资产增长率".to_string(), "%"),
        "net_profit_yoy_growth_ratio" => ("净利润同比增长率".to_string(), "%"),
        "operating_income_yoy_growth_ratio" => ("营业收入同比增长率".to_string(), "%"),
        "operating_profit_yoy_growth_ratio" => ("营业利润同比增长率".to_string(), "%"),
        "sale_gross_margin" => ("销售毛利率".to_string(), "%"),
        "sale_net_interest_ratio" => ("销售净利率".to_string(), "%"),
        "total_assets_net_ratio" => ("总资产收益率".to_string(), "%"),
        "index_deduct_weighted_avg_roe" => ("扣非加权ROE".to_string(), "%"),
        "index_weighted_avg_roe" => ("加权ROE".to_string(), "%"),
        "current_ratio" => ("流动比率".to_string(), ""),
        "quick_ratio" => ("速动比率".to_string(), ""),
        "assets_debt_ratio" => ("资产负债率".to_string(), "%"),
        "cash_ratio" => ("现金比率".to_string(), "%"),
        "earned_interest_multiple" => ("已获利息倍数".to_string(), "倍"),
        "long_term_debt_equity_ratio" => ("长期负债权益比率".to_string(), ""),
        "total_assets_turnover_ratio" => ("总资产周转率".to_string(), "次"),
        "inventory_turnover_ratio" => ("存货周转率".to_string(), "次"),
        "current_assets_turnover_ratio" => ("流动资产周转率".to_string(), "次"),
        "receive_account_turnover_ratio" => ("应收账款周转率".to_string(), "次"),
        "cash_operating_index" => ("现金营运指数".to_string(), ""),
        "operating_cash_flow_net_divide_income" => ("销售现金比率".to_string(), "%"),
        "net_profit_cash_content" => ("净利润现金含量".to_string(), "%"),
        "operating_cash_net_yoy_growth_ratio" => ("现金流量净额增长率".to_string(), "%"),
        "cash_meet_invest_ratio" => ("现金满足投资比率".to_string(), "%"),
        other => (other.to_string(), ""),
    }
}

fn parse_indicators(code: String, report: String, data: &Value) -> FinancialIndicators {
    let abilities = data["abilities"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .map(|ab| {
                    let ability = ab["ability"].as_str().unwrap_or("").to_string();
                    let indicators = ab["indicators"]
                        .as_array()
                        .map(|list| {
                            list.iter()
                                .filter_map(|it| {
                                    let id = it["index_id"].as_str()?.to_string();
                                    let (name, unit) = indicator_meta(&id);
                                    Some(FinancialIndicatorItem {
                                        id,
                                        name,
                                        unit: unit.to_string(),
                                        value: opt_num(&it["value"]),
                                    })
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    FinancialAbility {
                        label: ability_label(&ability).to_string(),
                        ability,
                        indicators,
                    }
                })
                .collect()
        })
        .unwrap_or_default();
    FinancialIndicators {
        code,
        report,
        abilities,
    }
}

/// 财务指标（成长/盈利/偿债/营运/现金流）；report 缺省按当前日期推最近披露期
pub async fn fetch_financial_indicators(
    code: &str,
    report: Option<&str>,
    api_key: &str,
) -> Result<FinancialIndicators, String> {
    let thscode = to_thscode(code).ok_or_else(|| "财务指标仅支持 6 位 A 股代码".to_string())?;
    let report = report
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| latest_report_period(&date_from_ms(now_ms())));
    let data = fetch_data(
        &format!(
            "/api/a-share/financials/indicators?thscode={}&report={}",
            thscode, report
        ),
        api_key,
        "财务指标",
    )
    .await?;
    Ok(parse_indicators(
        ticker_of(&thscode).to_string(),
        report,
        &data,
    ))
}

// —— 板块反查 / 板块指数 K 线 ——

fn parse_sectors(data: &Value) -> Vec<StockSectors> {
    data["item"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|it| {
                    let th = it["thscode"].as_str().unwrap_or("");
                    let code = ticker_of(th);
                    if code.len() != 6 {
                        return None;
                    }
                    let sectors = it["index_list"]
                        .as_array()
                        .map(|list| {
                            list.iter()
                                .filter_map(|s| {
                                    let thscode = s["thscode"].as_str()?.to_string();
                                    Some(SectorItem {
                                        thscode,
                                        name: s["name"].as_str().unwrap_or("").to_string(),
                                        kind: s["type"].as_str().unwrap_or("").to_string(),
                                    })
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    Some(StockSectors {
                        code: code.to_string(),
                        sectors,
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// 个股反查所属行业/概念/地域/特色板块（kind 缺省查全部四类）
pub async fn fetch_stock_sectors(
    codes: &[String],
    kind: Option<&str>,
    api_key: &str,
) -> Result<Vec<StockSectors>, String> {
    let k = match kind.map(str::trim).filter(|s| !s.is_empty()) {
        None => None,
        Some(v @ ("cn_concept" | "industry" | "region" | "tszs")) => Some(v),
        Some(x) => {
            return Err(format!(
                "非法板块类型: {}（仅 cn_concept/industry/region/tszs）",
                x
            ))
        }
    };
    let all = thscodes_csv(codes, 1000);
    if all.is_empty() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    for chunk in all.chunks(100) {
        let mut q = format!(
            "/api/a-share-index/constituents/ths-index-list-by-stock?thscode={}",
            chunk.join(",")
        );
        if let Some(v) = k {
            q.push_str(&format!("&type={}", v));
        }
        let data = fetch_data(&q, api_key, "所属板块").await?;
        out.extend(parse_sectors(&data));
    }
    Ok(out)
}

/// 指数/同花顺板块代码校验：6 位数字 + `.SH/.SZ/.BJ/.TI`
pub fn is_index_thscode(raw: &str) -> bool {
    let mut it = raw.split('.');
    let digits = it.next().unwrap_or("");
    let suffix = it.next().unwrap_or("");
    digits.len() == 6
        && digits.chars().all(|c| c.is_ascii_digit())
        && matches!(suffix, "TI" | "SH" | "SZ" | "BJ")
        && it.next().is_none()
}

/// 同花顺板块/指数日 K（近 5 年内，用于行业/概念相对强度）
pub async fn fetch_index_kline(
    thscode: &str,
    limit: u32,
    api_key: &str,
) -> Result<Vec<KlineItem>, String> {
    let th = thscode.trim().to_ascii_uppercase();
    if !is_index_thscode(&th) {
        return Err(format!("非法指数代码: {}", thscode));
    }
    let limit = limit.clamp(1, 1000);
    let end = now_ms();
    let start = end - window_days("day", limit).max(120) * MS_DAY;
    let data = fetch_data(
        &format!(
            "/api/a-share-index/prices/historical?thscode={}&interval=1d&start={}&end={}",
            th, start, end
        ),
        api_key,
        "板块指数K线",
    )
    .await?;
    let mut bars = parse_bars(&data);
    if bars.len() > limit as usize {
        bars = bars.split_off(bars.len() - limit as usize);
    }
    Ok(bars)
}

// —— 公告 / 资讯 ——

/// 个股公告列表（近 N 条，date 降序）
pub async fn fetch_stock_notices(
    code: &str,
    limit: u32,
    api_key: &str,
) -> Result<Vec<NoticeItem>, String> {
    let thscode = to_thscode(code).ok_or_else(|| "公告仅支持 6 位 A 股代码".to_string())?;
    let data = fetch_data(
        &format!(
            "/api/news/notice/list?thscode={}&ctime=0&limit={}&classify=all",
            thscode,
            limit.clamp(1, 50)
        ),
        api_key,
        "公告列表",
    )
    .await?;
    Ok(data["items"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|it| {
                    let seq = it["seq"].as_str()?.to_string();
                    Some(NoticeItem {
                        seq,
                        title: it["title"].as_str().unwrap_or("").to_string(),
                        date: it["date"].as_str().unwrap_or("").to_string(),
                        url: it["pc_url"].as_str().unwrap_or("").to_string(),
                    })
                })
                .collect()
        })
        .unwrap_or_default())
}

/// 公告详情与结构化解读（seq 取自公告列表）
pub async fn fetch_notice_detail(seq: &str, api_key: &str) -> Result<NoticeDetail, String> {
    let seq = seq.trim();
    if seq.is_empty() {
        return Err("公告 seq 不能为空".to_string());
    }
    let q: String = url::form_urlencoded::byte_serialize(seq.as_bytes()).collect();
    let data = fetch_data(
        &format!("/api/news/notice/detail?seq={}", q),
        api_key,
        "公告详情",
    )
    .await?;
    let summary = data["summary"]["items"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|it| {
                    let title = it["title"].as_str().unwrap_or("").to_string();
                    let content = it["content"].as_str().unwrap_or("").to_string();
                    if title.is_empty() && content.is_empty() {
                        None
                    } else {
                        Some(NoticeSummaryItem { title, content })
                    }
                })
                .collect()
        })
        .unwrap_or_default();
    Ok(NoticeDetail {
        seq: data["seq"].as_str().unwrap_or(seq).to_string(),
        title: data["title"].as_str().unwrap_or("").to_string(),
        report_period: data["report_period"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(String::from),
        summary,
    })
}

/// 个股分时资讯（最新 N 条）
pub async fn fetch_stock_news(
    code: &str,
    limit: u32,
    api_key: &str,
) -> Result<Vec<NewsItem>, String> {
    let thscode = to_thscode(code).ok_or_else(|| "个股资讯仅支持 6 位 A 股代码".to_string())?;
    let data = fetch_data(
        &format!(
            "/api/news/stock/timeline-list?thscode={}&offset=first",
            thscode
        ),
        api_key,
        "个股资讯",
    )
    .await?;
    Ok(data["items"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .take(limit.clamp(1, 30) as usize)
                .filter_map(|it| {
                    let title = it["title"].as_str()?.to_string();
                    Some(NewsItem {
                        title,
                        source: it["source"].as_str().unwrap_or("").to_string(),
                        summary: it["summary"].as_str().unwrap_or("").to_string(),
                        time: it["publish_time_ms"]
                            .as_i64()
                            .map(datetime_from_ms)
                            .unwrap_or_default(),
                        url: it["jump_url"].as_str().unwrap_or("").to_string(),
                    })
                })
                .collect()
        })
        .unwrap_or_default())
}

// —— 集合竞价 ——

fn parse_auction(data: &Value) -> Vec<AuctionItem> {
    data["item"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|it| {
                    let ticker = it["ticker"]
                        .as_str()
                        .unwrap_or_else(|| ticker_of(it["thscode"].as_str().unwrap_or("")));
                    if ticker.len() != 6 {
                        return None;
                    }
                    Some(AuctionItem {
                        code: ticker.to_string(),
                        name: it["name"].as_str().unwrap_or("").to_string(),
                        auction_price: num(&it["auction_price"]),
                        auction_pct: num(&it["auction_pct"]),
                        auction_volume: num(&it["auction_volume"]),
                        auction_amount: num(&it["auction_amount"]),
                        auction_unmatched: opt_num(&it["auction_unmatched"]),
                        auction_turnover_pct: opt_num(&it["auction_turnover_pct"]),
                        auction_yesterday_ratio_pct: opt_num(&it["auction_yesterday_ratio_pct"]),
                        auction_volume_ratio: opt_num(&it["auction_volume_ratio"]),
                        pre_close_price: num(&it["pre_close_price"]),
                        open_price: num(&it["open_price"]),
                        last_price: num(&it["last_price"]),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// A 股集合竞价快照（stage: live 实时 / final 终态，缺省 final；≤100 只）
pub async fn fetch_auction_snapshot(
    codes: &[String],
    stage: Option<&str>,
    api_key: &str,
) -> Result<Vec<AuctionItem>, String> {
    let st = match stage.map(str::trim) {
        Some("live") => "live",
        _ => "final",
    };
    let list = thscodes_csv(codes, 100);
    if list.is_empty() {
        return Err("集合竞价快照需要至少一个 6 位 A 股代码".to_string());
    }
    let data = fetch_data(
        &format!(
            "/api/a-share/auction/snapshot?thscodes={}&stage={}",
            list.join(","),
            st
        ),
        api_key,
        "集合竞价快照",
    )
    .await?;
    Ok(parse_auction(&data))
}

fn parse_auction_opportunities(data: &Value) -> Vec<AuctionOpportunity> {
    data["item"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|it| {
                    let ticker = it["ticker"]
                        .as_str()
                        .unwrap_or_else(|| ticker_of(it["thscode"].as_str().unwrap_or("")));
                    if ticker.len() != 6 {
                        return None;
                    }
                    Some(AuctionOpportunity {
                        code: ticker.to_string(),
                        name: it["name"].as_str().unwrap_or("").to_string(),
                        warn_name: it["warn_name"].as_str().unwrap_or("").to_string(),
                        time: it["warn_timestamp"]
                            .as_i64()
                            .map(datetime_from_ms)
                            .unwrap_or_default(),
                        bid_price: opt_num(&it["bid_price"]),
                        bid_change_pct: opt_num(&it["bid_change_ratio"]).map(|v| v * 100.0),
                        bid_amount: opt_num(&it["bid_amount"]),
                        grade: it["grade"].as_str().unwrap_or("").to_string(),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// 集合竞价机会筛选（date 缺省取实时/最近可用交易日，size ≤ 20）
pub async fn fetch_auction_opportunities(
    date: Option<&str>,
    limit: u32,
    api_key: &str,
) -> Result<Vec<AuctionOpportunity>, String> {
    let size = limit.clamp(1, 20);
    let mut q = format!(
        "/api/a-share/special-data/auction-stock-opportunities?page=1&size={}",
        size
    );
    if let Some(d) = date.map(str::trim).filter(|s| !s.is_empty()) {
        q.push_str(&format!("&date={}", d));
    }
    let data = fetch_data(&q, api_key, "集合竞价机会").await?;
    Ok(parse_auction_opportunities(&data))
}

// —— 异动监控 ——

/// 当前严重异动 / 重点监控记录
pub async fn fetch_abnormal_monitor(api_key: &str) -> Result<Vec<AbnormalMonitorItem>, String> {
    let data = fetch_data(
        "/api/a-share/special-data/abnormal-monitor-list",
        api_key,
        "异动监控",
    )
    .await?;
    Ok(data["item"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|it| {
                    let ticker = it["ticker"]
                        .as_str()
                        .unwrap_or_else(|| ticker_of(it["thscode"].as_str().unwrap_or("")));
                    if ticker.len() != 6 {
                        return None;
                    }
                    Some(AbnormalMonitorItem {
                        code: ticker.to_string(),
                        name: it["name"].as_str().unwrap_or("").to_string(),
                        label: it["monitor_label"].as_str().unwrap_or("").to_string(),
                        start_date: it["start_date_ms"]
                            .as_i64()
                            .map(date_from_ms)
                            .unwrap_or_default(),
                        end_date: it["end_date_ms"].as_i64().map(date_from_ms).unwrap_or_default(),
                    })
                })
                .collect()
        })
        .unwrap_or_default())
}

// —— 热榜扩展（飙升榜 / 历史热股榜 / 排名走势）——

/// 飙升榜（period: day / hour）
pub async fn fetch_skyrocket_list(
    api_key: &str,
    limit: u32,
    period: Option<&str>,
) -> Result<HotListData, String> {
    let p = match period.map(str::trim) {
        Some("hour") => "hour",
        _ => "day",
    };
    let data = fetch_data(
        &format!(
            "/api/a-share/special-data/skyrocket-list?period={}&limit={}",
            p,
            limit.clamp(1, 100)
        ),
        api_key,
        "飙升榜",
    )
    .await?;
    let mut items = parse_hot(&data);
    if items.is_empty() {
        return Err("同花顺飙升榜返回空列表".to_string());
    }
    fill_hot_changes(&mut items, api_key).await;
    Ok(HotListData { stock_list: items })
}

/// 历史热股榜（date 缺省取昨日；仅一年内）
pub async fn fetch_hot_history(
    date: Option<&str>,
    api_key: &str,
) -> Result<Vec<HotRankItem>, String> {
    let d = date
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| date_from_ms(now_ms() - MS_DAY));
    let data = fetch_data(
        &format!(
            "/api/a-share/special-data/hot-stock-list-history?date={}",
            d
        ),
        api_key,
        "历史热股榜",
    )
    .await?;
    Ok(data["item"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|it| {
                    let ticker = it["ticker"]
                        .as_str()
                        .unwrap_or_else(|| ticker_of(it["thscode"].as_str().unwrap_or("")));
                    if ticker.len() != 6 {
                        return None;
                    }
                    Some(HotRankItem {
                        code: ticker.to_string(),
                        name: it["name"].as_str().unwrap_or("").to_string(),
                        rank: it["rank"].as_i64().unwrap_or(0),
                    })
                })
                .collect()
        })
        .unwrap_or_default())
}

/// 个股热榜排名走势（最近 days 个自然日）
pub async fn fetch_hot_rank_trend(
    code: &str,
    days: u32,
    api_key: &str,
) -> Result<Vec<HotRankPoint>, String> {
    let thscode = to_thscode(code).ok_or_else(|| "热榜排名走势仅支持 6 位 A 股代码".to_string())?;
    let end = now_ms();
    let start = end - ((days.clamp(1, 365) as i64) - 1) * MS_DAY;
    let data = fetch_data(
        &format!(
            "/api/a-share/special-data/hot-stock-rank-trend?thscode={}&start_date={}&end_date={}",
            thscode,
            date_from_ms(start),
            date_from_ms(end)
        ),
        api_key,
        "热榜排名走势",
    )
    .await?;
    let mut points: Vec<HotRankPoint> = data["item"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|it| {
                    Some(HotRankPoint {
                        date: it["date"].as_str()?.to_string(),
                        rank: it["rank"].as_i64()?,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    points.sort_by(|a, b| a.date.cmp(&b.date));
    Ok(points)
}

// —— 分红送转事件（K 线除权标记）——

/// 个股分红/送转/配股事件（按日期升序）
pub async fn fetch_dividend_events(
    code: &str,
    api_key: &str,
) -> Result<Vec<DividendEvent>, String> {
    let thscode = to_thscode(code).ok_or_else(|| "复权事件仅支持 6 位 A 股代码".to_string())?;
    let data = fetch_data(
        &format!(
            "/api/a-share/corporate-actions/adjustment-factors?thscode={}",
            thscode
        ),
        api_key,
        "复权事件",
    )
    .await?;
    let mut events: Vec<DividendEvent> = data["item"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|it| {
                    let ms = it["ex_date_ms"].as_i64()?;
                    Some(DividendEvent {
                        date: date_from_ms(ms),
                        dividend_per_share: num(&it["dividend_per_share"]),
                        bonus_per_share: num(&it["per_share_bonus"]),
                        allotment_ratio: num(&it["allotment_ratio"]),
                        allotment_price: num(&it["allotment_price"]),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    events.sort_by(|a, b| a.date.cmp(&b.date));
    Ok(events)
}


#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn thscode_按板块加后缀() {
        assert_eq!(to_thscode("600519").as_deref(), Some("600519.SH"));
        assert_eq!(to_thscode("688981").as_deref(), Some("688981.SH"));
        assert_eq!(to_thscode("000001").as_deref(), Some("000001.SZ"));
        assert_eq!(to_thscode("300750").as_deref(), Some("300750.SZ"));
        assert_eq!(to_thscode("830799").as_deref(), Some("830799.BJ"));
        assert_eq!(to_thscode("920002").as_deref(), Some("920002.BJ"));
        assert_eq!(to_thscode(" 600519.SH ").as_deref(), Some("600519.SH"));
        assert_eq!(to_thscode("sh600519").as_deref(), Some("600519.SH"));
        assert_eq!(to_thscode("00700"), None, "5 位港股不走同花顺 K 线");
        assert_eq!(to_thscode("abc"), None);
    }

    #[test]
    fn ticker_去掉后缀() {
        assert_eq!(ticker_of("600519.SH"), "600519");
        assert_eq!(ticker_of("830799.BJ"), "830799");
    }

    #[test]
    fn 毫秒转日期按东八区() {
        // 2024-05-20 00:00:00 +08:00
        assert_eq!(date_from_ms(1_716_134_400_000), "2024-05-20");
        // 东八区当天 23:59 仍是同一天
        assert_eq!(date_from_ms(1_716_134_400_000 + 86_399_000), "2024-05-20");
        // 再下一秒跨到次日
        assert_eq!(date_from_ms(1_716_134_400_000 + 86_400_000), "2024-05-21");
    }

    #[test]
    fn 日期与天数可往返() {
        for date in ["2020-01-01", "2024-02-29", "2026-11-02"] {
            let days = parse_date(date).expect("应能解析");
            let (y, m, d) = civil_from_days(days);
            assert_eq!(format!("{:04}-{:02}-{:02}", y, m, d), date);
        }
    }

    #[test]
    fn 解析日k_成交量换算成手() {
        let data = json!({
            "item": [
                {"date_ms": 1_716_134_400_000i64, "open_price": 10.0, "high_price": 10.5, "low_price": 9.8, "close_price": 10.2, "volume": 123400.0, "turnover": 999.0},
                {"date_ms": 1_716_220_800_000i64, "open_price": 10.2, "high_price": 10.8, "low_price": 10.1, "close_price": 10.6, "volume": 200000.0, "turnover": 0.0}
            ]
        });
        let bars = parse_bars(&data);
        assert_eq!(bars.len(), 2);
        assert_eq!(bars[0].date, "2024-05-20");
        assert_eq!(bars[0].volume, 1234.0, "股 → 手（÷100）");
        assert_eq!(bars[0].turnover, 0.0, "成交额恒为 0，避免与腾讯路径两套单位");
        assert_eq!(bars[1].date, "2024-05-21");
    }

    #[test]
    fn 周k按月k聚合() {
        let mk = |date: &str, o: f64, c: f64, h: f64, l: f64, v: f64| KlineItem {
            date: date.to_string(),
            open: o,
            close: c,
            high: h,
            low: l,
            volume: v,
            turnover: 0.0,
        };
        // 2024-05-20(一) ~ 05-31(五)，跨两周
        let bars = vec![
            mk("2024-05-20", 10.0, 10.2, 10.3, 9.9, 100.0),
            mk("2024-05-21", 10.2, 10.1, 10.4, 10.0, 100.0),
            mk("2024-05-24", 10.1, 10.5, 10.6, 10.0, 100.0),
            mk("2024-05-27", 10.5, 10.8, 11.0, 10.4, 100.0),
            mk("2024-05-31", 10.8, 11.2, 11.3, 10.7, 100.0),
        ];
        let week = aggregate(&bars, "week");
        assert_eq!(week.len(), 2, "5/20~5/24 与 5/27~5/31 各一根");
        assert_eq!(week[0].date, "2024-05-24", "周 K 取该周最后一个交易日");
        assert_eq!(week[0].open, 10.0);
        assert_eq!(week[0].close, 10.5);
        assert_eq!(week[0].high, 10.6);
        assert_eq!(week[0].low, 9.9);
        assert_eq!(week[0].volume, 300.0);

        let month = aggregate(&bars, "month");
        assert_eq!(month.len(), 1);
        assert_eq!(month[0].date, "2024-05-31");
        assert_eq!(month[0].open, 10.0);
        assert_eq!(month[0].close, 11.2);
        assert_eq!(month[0].high, 11.3);
        assert_eq!(month[0].low, 9.9);
        assert_eq!(month[0].volume, 500.0);
    }

    #[test]
    fn 解析检索结果() {
        let data = json!({
            "item": [
                {"thscode": "601318.SH", "ticker": "601318", "name": "中国平安", "exchange": "SH", "asset_type": "a-share"},
                {"thscode": "000001.SZ", "ticker": "000001", "name": "平安银行", "exchange": "SZ", "asset_type": "a-share"},
                {"thscode": "00700.HK", "ticker": "00700", "name": "腾讯控股", "exchange": null, "asset_type": "hk-share"}
            ]
        });
        let out = parse_search(&data);
        assert_eq!(out.len(), 2, "5 位/无交易所的一律丢弃");
        assert_eq!(out[0].code, "601318");
        assert_eq!(out[0].market, "SH");
        assert_eq!(out[1].name, "平安银行");
    }

    #[test]
    fn 解析热榜并映射市场() {
        let data = json!({
            "item": [
                {"thscode": "603822.SH", "ticker": "603822", "name": "嘉澳环保", "rank": 1, "heat": "1941909", "rank_change": 7, "rank_trend": "up"},
                {"thscode": "000725.SZ", "ticker": "000725", "name": "京东方A", "rank": 2, "heat": "1000", "rank_change": -3, "rank_trend": "down"}
            ]
        });
        let items = parse_hot(&data);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].code, "603822");
        assert_eq!(items[0].order, 1);
        assert_eq!(items[0].rate, "1941909");
        assert_eq!(items[0].hot_rank_chg, 7);
        assert_eq!(items[0].market, 17);
        assert_eq!(items[1].market, 33);
        assert_eq!(items[1].hot_rank_chg, -3);
    }

    #[test]
    fn 日期转当日零点毫秒按东八区() {
        // 2024-05-20 00:00:00 +08:00 = 1716134400000
        assert_eq!(date_to_ms("2024-05-20"), Some(1_716_134_400_000));
        assert_eq!(date_to_ms("2024-13-01"), None);
        assert_eq!(date_to_ms("20240520"), None);
    }

    #[test]
    fn 题材按分隔符拆开并丢掉整句() {
        assert_eq!(
            split_themes("存储芯片+AI算力"),
            vec!["存储芯片".to_string(), "AI算力".to_string()]
        );
        assert_eq!(
            split_themes("机器人、减速器"),
            vec!["机器人".to_string(), "减速器".to_string()]
        );
        assert_eq!(split_themes("  "), Vec::<String>::new());
        // 超过 12 字的多半是整句描述，不当题材名
        assert!(split_themes("公司公告称拟收购某标的百分之五十一股权").is_empty());
        // 实测上游盘中常用「其它」占位，不能进题材榜
        assert!(split_themes("其它").is_empty());
        assert_eq!(
            split_themes("其它+存储芯片"),
            vec!["存储芯片".to_string()]
        );
    }

    #[test]
    fn 题材热度按只数计数且同票不重复() {
        let items = vec![
            json!({"limit_up_reason": "存储芯片+AI算力"}),
            json!({"limit_up_reason": "存储芯片"}),
            // 同一只票重复写同一题材，只算一次
            json!({"limit_up_reason": "存储芯片+存储芯片"}),
            json!({"limit_up_reason": null}),
            json!({"limit_up_reason": ""}),
        ];
        let heat = theme_heat(&items, 8);
        assert_eq!(heat.len(), 2);
        assert_eq!(heat[0].name, "存储芯片");
        assert_eq!(heat[0].count, 3);
        assert_eq!(heat[1].name, "AI算力");
        assert_eq!(heat[1].count, 1);
    }

    #[test]
    fn 解析情绪含缺失跌停家数() {
        let stats = json!({
            "trade_date": "2026-11-05",
            "timestamp": 1791957420015i64,
            "seal_rate": 0.647887323943662,
            "open_stock_count": 25,
            "limit_up_stock_count": 46,
            "touched_limit_up_stock_count": 71,
            "page_boards": [
                {"board_level": "one", "stock_count": 28, "promotion_rate": null},
                {"board_level": "two", "stock_count": 14, "promotion_rate": 0.25}
            ]
        });
        let pool = vec![
            json!({"continue_day_cnt": 2, "limit_up_reason": "存储芯片"}),
            json!({"continue_day_cnt": 5, "limit_up_reason": "存储芯片"}),
        ];
        let s = parse_sentiment(&stats, &pool, Some(9));
        assert_eq!(s.trade_date, "2026-11-05");
        assert_eq!(s.limit_up, 46);
        assert_eq!(s.touched, 71);
        assert_eq!(s.open_count, 25);
        assert_eq!(s.limit_down, Some(9));
        assert_eq!(s.max_board, 5);
        assert_eq!(s.boards.len(), 2);
        assert_eq!(s.boards[0].promotion_rate, None);
        assert_eq!(s.themes.len(), 1);
        assert_eq!(s.themes[0].count, 2);

        // 跌停数据没拉到 → None，不能当成「今天 0 跌停」
        let s2 = parse_sentiment(&stats, &[], None);
        assert_eq!(s2.limit_down, None);
        assert_eq!(s2.max_board, 0);
        assert!(s2.themes.is_empty());
    }

    #[test]
    fn 解析连板天梯保留空板位与未定次日() {
        let data = json!({
            "timestamp": 1793848495963i64,
            "window": {"length": 2, "date_list": ["2026-11-05", "2026-11-04"]},
            "item": [
                {"date": "2026-11-05", "boards": {
                    "two_board": [
                        {"ticker": "002309", "name": "中利集团", "board_num": 2, "seal_nextday": null}
                    ],
                    "three_board": [], "four_board": [], "five_board": [], "six_board": [], "seven_over": []
                }},
                {"date": "2026-11-04", "boards": {
                    "two_board": [
                        {"ticker": "600641", "name": "先导基电", "board_num": 2, "seal_nextday": true},
                        {"ticker": "001360", "name": "南矿集团", "board_num": 2, "seal_nextday": false}
                    ],
                    "seven_over": [
                        {"ticker": "603598", "name": "引力传媒", "board_num": 8, "seal_nextday": true}
                    ]
                }}
            ]
        });
        let l = parse_ladder(&data);
        assert_eq!(l.dates.len(), 2);
        assert_eq!(l.days.len(), 2);
        assert_eq!(l.days[0].date, "2026-11-05");
        assert_eq!(l.days[0].stocks.len(), 1);
        // 最近交易日没有次日结果 → None，不能当成 false
        assert_eq!(l.days[0].stocks[0].seal_nextday, None);
        assert_eq!(l.days[1].stocks.len(), 3);
        assert_eq!(l.days[1].stocks[1].seal_nextday, Some(false));
        // 七板以上也要收集进来
        let top = l.days[1].stocks.iter().find(|s| s.board_num == 8).unwrap();
        assert_eq!(top.code, "603598");
    }
}


// —— 板块行情（指数目录 + 指数行情快照 + 成分股）——

fn normalize_sector_kind(kind: Option<&str>) -> Result<&'static str, String> {
    match kind.map(str::trim).filter(|s| !s.is_empty()) {
        None | Some("industry") => Ok("industry"),
        Some("cn_concept") => Ok("cn_concept"),
        Some("region") => Ok("region"),
        Some("tszs") => Ok("tszs"),
        Some(x) => Err(format!(
            "非法板块类型: {}（仅 industry/cn_concept/region/tszs）",
            x
        )),
    }
}

/// 同花顺指数目录（概念/行业/地域/特色，单类全量返回）
pub fn parse_sector_catalog(data: &Value, kind: &str) -> Vec<SectorItem> {
    data["item"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|it| {
                    let thscode = it["thscode"].as_str()?.trim().to_ascii_uppercase();
                    let name = it["name"].as_str().unwrap_or("").trim().to_string();
                    if name.is_empty() || !is_index_thscode(&thscode) {
                        return None;
                    }
                    Some(SectorItem {
                        thscode,
                        name,
                        kind: kind.to_string(),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

pub async fn fetch_sector_catalog(
    kind: Option<&str>,
    api_key: &str,
) -> Result<Vec<SectorItem>, String> {
    let k = normalize_sector_kind(kind)?;
    let data = fetch_data(
        &format!("/api/a-share-index/catalog/ths-index-list?tag={}", k),
        api_key,
        "板块列表",
    )
    .await?;
    Ok(parse_sector_catalog(&data, k))
}

struct RawSectorQuote {
    thscode: String,
    last_price: f64,
    change_pct: f64,
    open: f64,
    high: f64,
    low: f64,
    prev_close: f64,
    volume: f64,
    turnover: f64,
}

fn parse_sector_quotes(data: &Value) -> Vec<RawSectorQuote> {
    data["item"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|it| {
                    let thscode = it["thscode"].as_str()?.trim().to_ascii_uppercase();
                    if !is_index_thscode(&thscode) {
                        return None;
                    }
                    Some(RawSectorQuote {
                        thscode,
                        last_price: opt_num(&it["last_price"]).unwrap_or(0.0),
                        change_pct: opt_num(&it["price_change_ratio_pct"]).unwrap_or(0.0),
                        open: opt_num(&it["open_price"]).unwrap_or(0.0),
                        high: opt_num(&it["high_price"]).unwrap_or(0.0),
                        low: opt_num(&it["low_price"]).unwrap_or(0.0),
                        prev_close: opt_num(&it["prev_price"]).unwrap_or(0.0),
                        volume: opt_num(&it["volume"]).unwrap_or(0.0),
                        turnover: opt_num(&it["turnover"]).unwrap_or(0.0),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

async fn fetch_sector_snapshots(
    thscodes: &[String],
    api_key: &str,
) -> Result<Vec<RawSectorQuote>, String> {
    let mut out = Vec::new();
    for chunk in thscodes.chunks(200) {
        let data = fetch_data(
            &format!(
                "/api/a-share-index/prices/snapshot?thscodes={}",
                chunk.join(",")
            ),
            api_key,
            "板块行情快照",
        )
        .await?;
        out.extend(parse_sector_quotes(&data));
    }
    Ok(out)
}

// —— 板块补充指标：量比 / 涨停家数 / 一目摘要 ——

#[derive(Debug, Clone, Copy)]
struct IndexBar {
    date_ms: i64,
    high: f64,
    low: f64,
    close: f64,
    volume: f64,
}

/// 板块指数日线缓存：(thscode, 窗口天数) → bars
fn hist_bar_cache() -> &'static Mutex<HashMap<(String, i64), Vec<IndexBar>>> {
    static CACHE: OnceLock<Mutex<HashMap<(String, i64), Vec<IndexBar>>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 东财板块资金流缓存：kind → (抓取时刻, 按归一化名称索引)
fn flow_cache(
) -> &'static Mutex<HashMap<String, (i64, HashMap<String, super::eastmoney::SectorFundFlow>)>> {
    static CACHE: OnceLock<
        Mutex<HashMap<String, (i64, HashMap<String, super::eastmoney::SectorFundFlow>)>>,
    > = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

async fn sector_flow_map(
    kind: &str,
) -> Option<HashMap<String, super::eastmoney::SectorFundFlow>> {
    const TTL_MS: i64 = 60_000;
    if let Some((at, m)) = flow_cache().lock().unwrap().get(kind) {
        if now_ms() - *at < TTL_MS {
            return Some(m.clone());
        }
    }
    match super::eastmoney::fetch_sector_fund_flow(kind).await {
        Ok(m) => {
            flow_cache()
                .lock()
                .unwrap()
                .insert(kind.to_string(), (now_ms(), m.clone()));
            Some(m)
        }
        Err(e) => {
            eprintln!("[sector] 资金流入跳过({}): {}", kind, e);
            None
        }
    }
}

/// 解析指数历史批量响应：thscode → bars（按日期升序，要求 OHLC 有效）
fn parse_hist_batch(data: &Value) -> HashMap<String, Vec<IndexBar>> {
    let mut out = HashMap::new();
    let Some(arr) = data["item"].as_array() else {
        return out;
    };
    for group in arr {
        let Some(thscode) = group["thscode"]
            .as_str()
            .map(|s| s.trim().to_ascii_uppercase())
        else {
            continue;
        };
        if !is_index_thscode(&thscode) {
            continue;
        }
        let mut bars: Vec<IndexBar> = group["item"]
            .as_array()
            .map(|list| {
                list.iter()
                    .filter_map(|b| {
                        let date_ms = b["date_ms"].as_i64()?;
                        let high = opt_num(&b["high_price"])?;
                        let low = opt_num(&b["low_price"])?;
                        let close = opt_num(&b["close_price"])?;
                        if !(high > 0.0 && low > 0.0 && close > 0.0) {
                            return None;
                        }
                        let volume = opt_num(&b["volume"]).unwrap_or(0.0);
                        Some(IndexBar {
                            date_ms,
                            high,
                            low,
                            close,
                            volume,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        bars.sort_by_key(|b| b.date_ms);
        if !bars.is_empty() {
            out.insert(thscode, bars);
        }
    }
    out
}

/// 当前上海时间已开盘的连续竞价分钟数（0-240；0 表示集合竞价/未开盘）
fn trading_elapsed_minutes(ms: i64) -> f64 {
    let local = ms + 8 * 3_600_000;
    let minutes = local.rem_euclid(MS_DAY) / 60_000;
    if minutes < 570 {
        0.0
    } else if minutes <= 690 {
        (minutes - 570) as f64
    } else if minutes < 780 {
        120.0
    } else if minutes <= 900 {
        (120 + minutes - 780) as f64
    } else {
        240.0
    }
}

/// current_date 之前最近 5 个交易日的均量（跳过零成交量与当日 K）
fn avg5_before(bars: &[IndexBar], current_date: &str) -> Option<f64> {
    let mut prev: Vec<(i64, f64)> = bars
        .iter()
        .filter(|b| b.volume > 0.0 && date_from_ms(b.date_ms).as_str() < current_date)
        .map(|b| (b.date_ms, b.volume))
        .collect();
    if prev.is_empty() {
        return None;
    }
    prev.sort_by_key(|b| b.0);
    let start = prev.len().saturating_sub(5);
    let last = &prev[start..];
    let sum: f64 = last.iter().map(|(_, v)| *v).sum();
    Some(sum / last.len() as f64)
}

/// 量比 =（当日成交量 / 已开盘分钟数）/（近 5 日均量 / 240）
/// 历史数据尚无当日 K（盘前/休市）时按上一交易日全天口径计算。
fn volume_ratio_from_bars(bars: &[IndexBar], snapshot_volume: f64, now: i64) -> Option<f64> {
    if !(snapshot_volume > 0.0) || bars.is_empty() {
        return None;
    }
    let today = date_from_ms(now);
    let last_date = bars
        .iter()
        .map(|b| date_from_ms(b.date_ms))
        .max()?;
    let (current_date, elapsed) = if last_date == today {
        (today, trading_elapsed_minutes(now).min(240.0))
    } else {
        (last_date, 240.0)
    };
    if elapsed <= 0.0 {
        return None;
    }
    let avg5 = avg5_before(bars, &current_date)?;
    let ratio = (snapshot_volume / elapsed) / (avg5 / 240.0);
    if !ratio.is_finite() || ratio <= 0.0 {
        return None;
    }
    Some((ratio * 100.0).round() / 100.0)
}

async fn fetch_index_hist_chunk(
    chunk: Vec<String>,
    api_key: &str,
    end_ms: i64,
    window_days: i64,
) -> Result<HashMap<String, Vec<IndexBar>>, String> {
    let start = end_ms - window_days * MS_DAY;
    let data = fetch_data(
        &format!(
            "/api/a-share-index/prices/historical-batch?thscodes={}&interval=1d&start={}&end={}",
            chunk.join(","),
            start,
            end_ms
        ),
        api_key,
        "板块指数历史",
    )
    .await?;
    Ok(parse_hist_batch(&data))
}

/// 批量取板块指数日线（每批 10 只，4 路并发）；只复用含当日 K 的缓存
async fn fetch_sector_hist(
    codes: &[String],
    window_days: i64,
    api_key: &str,
) -> HashMap<String, Vec<IndexBar>> {
    let now = now_ms();
    let today = date_from_ms(now);
    let mut out = HashMap::new();
    let mut missing = Vec::new();
    {
        let cache = hist_bar_cache().lock().unwrap();
        for c in codes {
            if let Some(bars) = cache.get(&(c.clone(), window_days)) {
                if bars.iter().any(|b| date_from_ms(b.date_ms) == today) {
                    out.insert(c.clone(), bars.clone());
                    continue;
                }
            }
            missing.push(c.clone());
        }
    }
    if missing.is_empty() {
        return out;
    }
    let chunks: Vec<Vec<String>> = missing.chunks(10).map(|c| c.to_vec()).collect();
    let fetched: Vec<HashMap<String, Vec<IndexBar>>> = futures_util::stream::iter(
        chunks.into_iter().map(|chunk| async move {
            match fetch_index_hist_chunk(chunk, api_key, now, window_days).await {
                Ok(m) => m,
                Err(e) => {
                    eprintln!("[sector] 指数历史批次失败: {}", e);
                    HashMap::new()
                }
            }
        }),
    )
    .buffer_unordered(4)
    .collect()
    .await;
    let mut cache = hist_bar_cache().lock().unwrap();
    for m in fetched {
        for (code, bars) in m {
            if bars.iter().any(|b| date_from_ms(b.date_ms) == today) {
                cache.insert((code.clone(), window_days), bars.clone());
            }
            out.insert(code, bars);
        }
    }
    out
}

fn parse_limit_up_codes(data: &Value) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for it in data["item"].as_array().into_iter().flatten() {
        let th = it["thscode"].as_str().unwrap_or("");
        let ticker = it["ticker"]
            .as_str()
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .map(String::from)
            .unwrap_or_else(|| ticker_of(th).to_string());
        if ticker.len() == 6
            && ticker.chars().all(|c| c.is_ascii_digit())
            && seen.insert(ticker.clone())
        {
            out.push(ticker);
        }
    }
    out
}

async fn fetch_limit_up_codes(date: &str, api_key: &str) -> Result<Vec<String>, String> {
    let ms = date_to_ms(date).ok_or_else(|| format!("非法交易日: {}", date))?;
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut page = 1u64;
    loop {
        let data = fetch_data(
            &format!(
                "/api/a-share/special-data/limit-up-pool?date_ms={}&page={}&size=200&sort_field=continue_day_cnt&sort_dir=desc",
                ms, page
            ),
            api_key,
            "涨停池",
        )
        .await?;
        for code in parse_limit_up_codes(&data) {
            if seen.insert(code.clone()) {
                out.push(code);
            }
        }
        let pages = data["pagination"]["pages"].as_u64().unwrap_or(1);
        let empty = data["item"]
            .as_array()
            .map(|a| a.is_empty())
            .unwrap_or(true);
        if page >= pages || page >= 10 || empty {
            break;
        }
        page += 1;
    }
    Ok(out)
}

fn count_sector_limit_ups(sectors: &[StockSectors]) -> HashMap<String, u32> {
    let mut counts: HashMap<String, u32> = HashMap::new();
    for s in sectors {
        let mut seen = HashSet::new();
        for sec in &s.sectors {
            if sec.thscode.is_empty() || !seen.insert(sec.thscode.as_str()) {
                continue;
            }
            *counts.entry(sec.thscode.clone()).or_insert(0) += 1;
        }
    }
    counts
}

async fn fetch_limit_up_counts(
    date: &str,
    api_key: &str,
) -> Result<HashMap<String, u32>, String> {
    let codes = fetch_limit_up_codes(date, api_key).await?;
    if codes.is_empty() {
        return Ok(HashMap::new());
    }
    let sectors = fetch_stock_sectors(&codes, None, api_key).await?;
    Ok(count_sector_limit_ups(&sectors))
}

#[allow(clippy::too_many_arguments)]
fn make_sector_item(
    thscode: &str,
    name: String,
    kind: String,
    quote: Option<&RawSectorQuote>,
    bars: Option<&[IndexBar]>,
    flow: Option<&super::eastmoney::SectorFundFlow>,
    limit_up: Option<&HashMap<String, u32>>,
    now: i64,
) -> SectorBoardItem {
    let volume = quote.map(|x| x.volume).unwrap_or(0.0);
    let volume_ratio = bars.and_then(|b| volume_ratio_from_bars(b, volume, now));
    SectorBoardItem {
        thscode: thscode.to_string(),
        name,
        kind,
        last_price: quote.map(|x| x.last_price).unwrap_or(0.0),
        change_pct: quote.map(|x| x.change_pct).unwrap_or(0.0),
        open: quote.map(|x| x.open).unwrap_or(0.0),
        high: quote.map(|x| x.high).unwrap_or(0.0),
        low: quote.map(|x| x.low).unwrap_or(0.0),
        prev_close: quote.map(|x| x.prev_close).unwrap_or(0.0),
        volume,
        turnover: quote.map(|x| x.turnover).unwrap_or(0.0),
        main_net_inflow: flow.map(|f| f.main_net_inflow),
        volume_ratio,
        limit_up_count: limit_up.map(|m| m.get(thscode).copied().unwrap_or(0)),
    }
}

/// 板块列表 + 最新行情快照 + 补充指标（目录顺序不变；无快照的指数价格字段为 0）
pub async fn fetch_sector_board(
    kind: Option<&str>,
    api_key: &str,
) -> Result<Vec<SectorBoardItem>, String> {
    let k = normalize_sector_kind(kind)?;
    let catalog = fetch_sector_catalog(Some(k), api_key).await?;
    if catalog.is_empty() {
        return Ok(Vec::new());
    }
    let codes: Vec<String> = catalog.iter().map(|s| s.thscode.clone()).collect();
    let now = now_ms();
    let today = date_from_ms(now);
    let flow_industry = async {
        if k == "industry" {
            sector_flow_map("industry").await
        } else {
            None
        }
    };
    let flow_concept = async {
        if k == "cn_concept" {
            sector_flow_map("cn_concept").await
        } else {
            None
        }
    };
    let (snap_res, hist_map, lim_res, fi, fc) = tokio::join!(
        fetch_sector_snapshots(&codes, api_key),
        fetch_sector_hist(&codes, 24, api_key),
        fetch_limit_up_counts(&today, api_key),
        flow_industry,
        flow_concept,
    );
    let quotes = snap_res?;
    let by: HashMap<String, RawSectorQuote> = quotes
        .into_iter()
        .map(|q| (q.thscode.clone(), q))
        .collect();
    let lim = match lim_res {
        Ok(m) => Some(m),
        Err(e) => {
            eprintln!("[sector] 涨停统计跳过: {}", e);
            None
        }
    };
    let flows = if k == "industry" {
        fi
    } else if k == "cn_concept" {
        fc
    } else {
        None
    };
    Ok(catalog
        .into_iter()
        .map(|s| {
            let key = super::eastmoney::sector_name_key(&s.name);
            let flow = flows.as_ref().and_then(|m| m.get(&key));
            let thscode = s.thscode.clone();
            make_sector_item(
                &thscode,
                s.name,
                s.kind,
                by.get(&thscode),
                hist_map.get(&thscode).map(|v| v.as_slice()),
                flow,
                lim.as_ref(),
                now,
            )
        })
        .collect())
}

/// 板块成分股（单指数）
pub fn parse_sector_constituents(data: &Value) -> Vec<SectorConstituent> {
    data["item"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|it| {
                    let th = it["thscode"].as_str().unwrap_or("");
                    let ticker = it["ticker"]
                        .as_str()
                        .map(str::trim)
                        .filter(|t| !t.is_empty())
                        .map(String::from)
                        .unwrap_or_else(|| ticker_of(th).to_string());
                    if ticker.len() != 6 || !ticker.chars().all(|c| c.is_ascii_digit()) {
                        return None;
                    }
                    Some(SectorConstituent {
                        code: ticker,
                        name: it["name"].as_str().unwrap_or("").trim().to_string(),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

pub async fn fetch_sector_constituents(
    thscode: &str,
    api_key: &str,
) -> Result<Vec<SectorConstituent>, String> {
    let th = thscode.trim().to_ascii_uppercase();
    if !is_index_thscode(&th) {
        return Err(format!("非法板块代码: {}", thscode));
    }
    let data = fetch_data(
        &format!(
            "/api/a-share-index/constituents/ths-stock-list?thscode={}",
            th
        ),
        api_key,
        "板块成分股",
    )
    .await?;
    Ok(parse_sector_constituents(&data))
}

#[cfg(test)]
mod fuyao_ext_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn 默认报告期按披露截止日近似() {
        assert_eq!(latest_report_period("2026-01-15"), "2025-3");
        assert_eq!(latest_report_period("2026-04-30"), "2025-3");
        assert_eq!(latest_report_period("2026-05-01"), "2026-1");
        assert_eq!(latest_report_period("2026-08-31"), "2026-1");
        assert_eq!(latest_report_period("2026-09-01"), "2026-2");
        assert_eq!(latest_report_period("2026-10-31"), "2026-2");
        assert_eq!(latest_report_period("2026-11-01"), "2026-3");
        assert_eq!(latest_report_period("2026-12-16"), "2026-3");
    }

    #[test]
    fn 毫秒转日期时间按东八区() {
        assert_eq!(datetime_from_ms(1_716_134_400_000), "2024-05-20 00:00");
        assert_eq!(datetime_from_ms(1_716_134_400_000 + 9 * 3_600_000 + 5 * 60_000), "2024-05-20 09:05");
    }

    #[test]
    fn 指标名映射与未知指标兜底() {
        assert_eq!(indicator_meta("sale_gross_margin"), ("销售毛利率".to_string(), "%"));
        assert_eq!(indicator_meta("total_assets_turnover_ratio"), ("总资产周转率".to_string(), "次"));
        assert_eq!(indicator_meta("unknown_id"), ("unknown_id".to_string(), ""));
        assert_eq!(ability_label("cash-flow"), "现金流");
        assert_eq!(ability_label("x"), "其他");
    }

    #[test]
    fn 指数代码校验() {
        assert!(is_index_thscode("881273.TI"));
        assert!(is_index_thscode("000001.SH"));
        assert!(!is_index_thscode("600519.SZ.X"));
        assert!(!is_index_thscode("60051.TI"));
        assert!(!is_index_thscode("600519.hk"));
    }

    #[test]
    fn 批量thscode去重并截断() {
        let codes = vec![
            "600519".to_string(),
            "600519.SH".to_string(),
            "000001".to_string(),
            "00700".to_string(),
        ];
        assert_eq!(thscodes_csv(&codes, 10), vec!["600519.SH", "000001.SZ"]);
        assert_eq!(thscodes_csv(&codes, 1), vec!["600519.SH"]);
    }

    #[test]
    fn 解析异动解读() {
        let data = json!({"item": [{
            "thscode": "600173.SH", "stock_name": "卧龙新能", "tag_name": "涨停",
            "keyword_list": ["机器人", "并购"], "analysis_content": "解读正文"
        }]});
        let items = parse_anomaly(&data);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].code, "600173");
        assert_eq!(items[0].tag, "涨停");
        assert_eq!(items[0].keywords.len(), 2);
        assert_eq!(items[0].content, "解读正文");
    }

    #[test]
    fn 解析龙虎榜含机构与游资席位() {
        let data = json!({
            "trade_date": "2026-12-15", "board_type": "all", "stock_count": 1,
            "stock_items": [{
                "thscode": "603991.SH", "ticker": "603991", "name": "领先股份",
                "change": 0.040153, "net_value": 99268588.16, "net_rate": 0.04260888,
                "buy_value": 544909958.4, "sell_value": 445641370.24, "range_days": 3,
                "hot_rank": 432, "org_net_value": 379560596.32, "org_net_rate": 0.16291813,
                "org_buy_num": 3, "org_sell_num": 0, "hot_money_net_value": -141950707.8,
                "concept_list": [{"name": "芯片概念"}], "limit_reason": "半导体"
            }],
            "hot_money_items": [{
                "name": "T王", "buying": 327505156.32,
                "rows": [{
                    "thscode": "600839.SH", "ticker": "600839", "name": "四川长虹",
                    "change": -0.076495, "net_value": 31295837, "net_rate": 0.00223662,
                    "hot_money_item_net_value": 243405321.23, "hot_money_item_net_rate": 0.0173954
                }]
            }]
        });
        let d = parse_dragon_tiger(&data);
        assert_eq!(d.trade_date, "2026-12-15");
        assert_eq!(d.stocks.len(), 1);
        let s = &d.stocks[0];
        assert!((s.change_pct - 4.0153).abs() < 1e-6);
        assert!((s.net_rate_pct - 4.260888).abs() < 1e-4);
        assert_eq!(s.org_buy_num, Some(3));
        assert_eq!(s.concepts, vec!["芯片概念"]);
        assert_eq!(d.hot_money.len(), 1);
        let hm = &d.hot_money[0].stocks[0];
        assert!((hm.net_value - 243405321.23).abs() < 1.0);
    }

    #[test]
    fn 解析财务指标与空值() {
        let data = json!({"abilities": [
            {"ability": "growth", "indicators": [
                {"index_id": "operating_income_yoy_growth_ratio", "value": "39.66815900"},
                {"index_id": "net_profit_yoy_growth_ratio", "value": null}
            ]},
            {"ability": "profitability", "indicators": [
                {"index_id": "sale_gross_margin", "value": "89.0408"}
            ]}
        ]});
        let out = parse_indicators("300033".to_string(), "2025-3".to_string(), &data);
        assert_eq!(out.abilities.len(), 2);
        assert_eq!(out.abilities[0].label, "成长能力");
        assert_eq!(out.abilities[0].indicators[0].name, "营业收入同比增长率");
        assert_eq!(out.abilities[0].indicators[0].value, Some(39.668159));
        assert_eq!(out.abilities[0].indicators[1].value, None);
        assert_eq!(out.abilities[1].indicators[0].unit, "%");
    }

    #[test]
    fn 解析板块反查() {
        let data = json!({"item": [
            {"thscode": "600519.SH", "index_list": [
                {"thscode": "881273.TI", "name": "白酒", "type": "industry"}
            ]},
            {"thscode": "000000.SZ", "index_list": []}
        ]});
        let out = parse_sectors(&data);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].code, "600519");
        assert_eq!(out[0].sectors[0].name, "白酒");
        assert_eq!(out[0].sectors[0].kind, "industry");
        assert!(out[1].sectors.is_empty());
    }

    #[test]
    fn 解析竞价快照与机会() {
        let data = json!({"item": [{
            "thscode": "600519.SH", "ticker": "600519", "name": "贵州茅台",
            "auction_price": 1521.11, "auction_pct": -0.2551, "auction_volume": 131.0,
            "auction_amount": 19926541, "auction_unmatched": 3.0, "auction_turnover_pct": 0.001,
            "auction_yesterday_ratio_pct": 0.3551, "auction_volume_ratio": 0.655,
            "pre_close_price": 1525.0, "open_price": 1521.11, "last_price": 1514.02
        }]});
        let items = parse_auction(&data);
        assert_eq!(items[0].code, "600519");
        assert_eq!(items[0].auction_pct, -0.2551);

        let data2 = json!({"item": [{
            "thscode": "600004.SH", "ticker": "600004", "name": "白云机场",
            "warn_name": "竞价抢筹", "warn_timestamp": 1797297902000i64,
            "bid_price": 8.48, "bid_change_ratio": 0.022919, "bid_amount": 9006608, "grade": "0"
        }]});
        let opp = parse_auction_opportunities(&data2);
        assert_eq!(opp[0].warn_name, "竞价抢筹");
        assert!((opp[0].bid_change_pct.unwrap() - 2.2919).abs() < 1e-4);
    }

    #[test]
    fn 解析热榜走势与历史榜() {
        let data = json!({"item": [
            {"thscode": "600519.SH", "ticker": "600519", "date": "2026-12-02", "rank": 125},
            {"thscode": "600519.SH", "ticker": "600519", "date": "2026-12-01", "rank": 102}
        ]});
        let mut pts: Vec<HotRankPoint> = data["item"].as_array().unwrap().iter().filter_map(|it| {
            Some(HotRankPoint { date: it["date"].as_str()?.to_string(), rank: it["rank"].as_i64()? })
        }).collect();
        pts.sort_by(|a, b| a.date.cmp(&b.date));
        assert_eq!(pts[0].rank, 102);
    }

    #[test]
    fn 解析板块目录与快照() {
        let catalog = json!({"item": [
            {"thscode": "881273.TI", "name": "白酒"},
            {"thscode": "bad", "name": "非法"}
        ]});
        let list = parse_sector_catalog(&catalog, "industry");
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].thscode, "881273.TI");
        assert_eq!(list[0].kind, "industry");

        let snap = json!({"item": [{
            "thscode": "881273.TI", "ticker": "881273",
            "last_price": 3826.596, "price_change": -7.925,
            "price_change_ratio_pct": 1.295872, "open_price": 3817.787,
            "high_price": 3852.758, "low_price": 3769.264,
            "prev_price": 3834.521, "volume": 734357230, "turnover": 4759401600.0
        }]});
        let quotes = parse_sector_quotes(&snap);
        assert_eq!(quotes.len(), 1);
        assert!((quotes[0].change_pct - 1.295872).abs() < 1e-6);
        assert!((quotes[0].turnover - 4759401600.0).abs() < 1.0);
        assert!((quotes[0].prev_close - 3834.521).abs() < 1e-6);
    }

    #[test]
    fn 解析板块成分股() {
        let data = json!({"item": [
            {"thscode": "600519.SH", "ticker": "600519", "name": "贵州茅台"},
            {"thscode": "000858.SZ", "name": "五粮液"},
            {"thscode": "830799.BJ", "ticker": "830799", "name": "艾融软件"},
            {"thscode": "bad", "name": "无代码"}
        ]});
        let out = parse_sector_constituents(&data);
        assert_eq!(out.len(), 3);
        assert_eq!(out[0].code, "600519");
        assert_eq!(out[1].code, "000858");
        assert_eq!(out[2].code, "830799");
    }

    #[test]
    fn 解析板块量能并计算量比() {
        let day_ms = |d: &str| date_to_ms(d).unwrap();
        let data = json!({"item": [
            {"thscode": "881273.TI", "item": [
                {"date_ms": day_ms("2026-12-16"), "high_price": 10.5, "low_price": 9.5, "close_price": 10.0, "volume": 500.0},
                {"date_ms": day_ms("2026-12-10"), "high_price": 10.5, "low_price": 9.5, "close_price": 10.0, "volume": 1000.0},
                {"date_ms": day_ms("2026-12-14"), "high_price": 10.5, "low_price": 9.5, "close_price": 10.0, "volume": 1000.0},
                {"date_ms": day_ms("2026-12-15"), "high_price": 10.5, "low_price": 9.5, "close_price": 10.0, "volume": 1000.0},
                {"date_ms": day_ms("2026-12-09"), "volume": 1000.0}
            ]},
            {"thscode": "bad", "item": []}
        ]});
        let parsed = parse_hist_batch(&data);
        let bars = parsed.get("881273.TI").unwrap();
        assert_eq!(bars.len(), 4);
        assert_eq!(bars[0].date_ms, day_ms("2026-12-10"));
        assert_eq!(avg5_before(bars, "2026-12-16"), Some(1000.0));

        // 10:30：已开盘 60 分钟；当日量 500，折合全天 2000 是 5 日均量的 2 倍
        let at_1030 = day_ms("2026-12-16") + (10 * 60 + 30) * 60_000;
        assert_eq!(trading_elapsed_minutes(at_1030), 60.0);
        assert_eq!(volume_ratio_from_bars(bars, 500.0, at_1030), Some(2.0));
        // 盘前不计
        let at_920 = day_ms("2026-12-16") + (9 * 60 + 20) * 60_000;
        assert_eq!(trading_elapsed_minutes(at_920), 0.0);
        assert_eq!(volume_ratio_from_bars(bars, 500.0, at_920), None);
        // 收盘后按全天口径
        let at_1530 = day_ms("2026-12-16") + (15 * 60 + 30) * 60_000;
        assert_eq!(volume_ratio_from_bars(bars, 500.0, at_1530), Some(0.5));
        // 休市日（历史无当日 K）按上一交易日全天口径
        let holiday = day_ms("2026-12-17") + 10 * 3_600_000;
        assert_eq!(volume_ratio_from_bars(bars, 1000.0, holiday), Some(1.0));
        assert_eq!(volume_ratio_from_bars(bars, 0.0, at_1530), None);
    }

    #[test]
    fn 解析涨停池并统计板块涨停数() {
        let data = json!({
            "pagination": {"total": 2, "pages": 1},
            "item": [
                {"thscode": "600376.SH", "ticker": "600376"},
                {"thscode": "002133.SZ"},
                {"thscode": "600376.SH", "ticker": "600376"}
            ]
        });
        assert_eq!(parse_limit_up_codes(&data), vec!["600376", "002133"]);

        let sectors = vec![StockSectors {
            code: "600376".into(),
            sectors: vec![
                SectorItem {
                    thscode: "881273.TI".into(),
                    name: "白酒".into(),
                    kind: "industry".into(),
                },
                SectorItem {
                    thscode: "881273.TI".into(),
                    name: "白酒".into(),
                    kind: "industry".into(),
                },
                SectorItem {
                    thscode: "885431.TI".into(),
                    name: "机器人".into(),
                    kind: "cn_concept".into(),
                },
            ],
        }];
        let counts = count_sector_limit_ups(&sectors);
        assert_eq!(counts.get("881273.TI"), Some(&1));
        assert_eq!(counts.get("885431.TI"), Some(&1));
    }
}
