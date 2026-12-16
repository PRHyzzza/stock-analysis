use crate::api::{
    call_llm as call_llm_api, fetch_hot_list, fetch_index_daily_range, fetch_index_quote,
    fetch_intraday_data, fetch_kline_data,
    fetch_money_flow, fetch_money_flow_eastmoney, fetch_money_flow_history, fetch_search_results,
    fetch_stock_quote, fetch_stock_quotes_batch, fetch_trading_days, fetch_usd_index_history, fuyao,
    market_dump,
};
use crate::db;
use crate::types::{
    AbnormalMonitorItem, AlertEventInput, AnomalyItem, AuctionItem, AuctionOpportunity,
    CompareSeries, DateClose, DbStats, DividendEvent, DragonTigerData, FinancialIndicators,
    HotListData, HotRankItem, HotRankPoint, IntradayData, KlineCodeInfo, KlineItem, LimitUpLadder,
    MarketDumpProgress, MarketDumpSummary, MarketIndex, MarketSentiment, MoneyFlow,
    MoneyFlowHistoryItem, NewsItem, NoticeDetail, NoticeItem, SearchResult, SectorBoardItem,
    SectorConstituent, StockQuote, StockSectors, UpdateInfo, ValuationItem,
};
use std::fs;
use tauri::{Emitter, Manager};

/// 把同步的本地库/文件读写挪到阻塞线程池执行。
/// db.rs 的 record_* / query_* 内部是 `Mutex<Connection>` + 同步 SQLite 调用，
/// 直接在 async 命令里跑会占住 tokio worker 线程（落库慢时其它命令一起卡）。
async fn blocking<T, F>(what: &'static str, f: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| format!("{}任务执行失败: {}", what, e))?
}

/// 取出可用的同花顺 API Key（空串/纯空白视为未配置）
fn fuyao_key(api_key: &Option<String>) -> Option<&str> {
    api_key.as_deref().map(str::trim).filter(|k| !k.is_empty())
}

/// 获取个股 K 线数据（日/周/月/分钟）
#[tauri::command]
pub async fn get_stock_kline(
    code: String,
    period: String,
    limit: Option<u32>,
    api_key: Option<String>,
) -> Result<Vec<KlineItem>, String> {
    // 周期先归一化（白名单），落库也统一用规范值，避免 "DAY"/"day" 混成两份历史
    let period = crate::api::tencent::normalize_period(&period)?;
    // 日/周/月：配了同花顺 Key 就走官方 K 线（前复权、最长 10 年、周月本地聚合）；
    // 分钟 K 官方不提供，仍走腾讯。任何失败都降级到腾讯，绝不让图表空掉。
    // 只对「6 位裸码 A 股」走同花顺：港股（5 位）与带 sh/sz 前缀的指数代码一律留在腾讯，
    // 否则 `sh000001` 会被误当成 000001.SZ（平安银行）拉到完全错误的 K 线
    let is_plain_a_share = {
        let c = code.trim();
        c.len() == 6 && c.chars().all(|ch| ch.is_ascii_digit())
    };
    let items = match fuyao_key(&api_key) {
        Some(key) if matches!(period, "day" | "week" | "month") && is_plain_a_share => {
            let want = limit.unwrap_or(120).clamp(1, 1000);
            match fuyao::fetch_kline(&code, period, want, key).await {
                Ok(v) if !v.is_empty() => v,
                Ok(_) => fetch_kline_data(&code, period, limit).await?,
                Err(e) => {
                    eprintln!("[fuyao] K 线降级到腾讯: {e}");
                    fetch_kline_data(&code, period, limit).await?
                }
            }
        }
        _ => fetch_kline_data(&code, period, limit).await?,
    };
    // 历史库是旁路：落库失败只记日志，不影响本次返回
    let code_for_db = code.clone();
    let period_for_db = period.to_string();
    let items_for_db = items.clone();
    blocking("K 线落库", move || {
        db::record_kline(&code_for_db, &period_for_db, &items_for_db);
        Ok(())
    })
    .await?;
    Ok(items)
}

/// 获取个股分时数据
#[tauri::command]
pub async fn get_stock_intraday(code: String) -> Result<IntradayData, String> {
    fetch_intraday_data(&code).await
}

/// 获取个股实时行情
#[tauri::command]
pub async fn get_stock_quote(code: String) -> Result<StockQuote, String> {
    let quote = fetch_stock_quote(&code).await?;
    let quote_for_db = quote.clone();
    blocking("行情落库", move || {
        db::record_quotes(std::slice::from_ref(&quote_for_db));
        Ok(())
    })
    .await?;
    Ok(quote)
}

/// 指数代码 → 显示名称（兜底条目用，避免前端显示裸代码）
fn index_name(code: &str) -> &'static str {
    match code {
        "000001" => "上证指数",
        "399001" => "深证成指",
        "399006" => "创业板指",
        "000300" => "沪深300",
        "000688" => "科创50",
        "000905" => "中证500",
        _ => "未知指数",
    }
}

/// 获取当前应用版本
#[tauri::command]
pub fn get_app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

/// 去掉版本号前缀/空白，只剩可比较的部分（`v0.1.3` → `0.1.3`）
fn normalize_version(s: &str) -> String {
    s.trim().trim_start_matches(['v', 'V']).trim().to_string()
}

/// 把版本号切成 (主体数字段, 预发布标签)，主体只取 `-`/`+` 之前的部分。
/// 非法段（parse 失败）按 0 处理，避免整段被丢弃后错位（如 `v0.1.x`）。
fn parse_version(s: &str) -> (Vec<u64>, String) {
    let s = normalize_version(s);
    let core_end = s.find(['-', '+']).unwrap_or(s.len());
    let (core, rest) = s.split_at(core_end);
    let numbers: Vec<u64> = core
        .split('.')
        .map(|seg| seg.trim().parse::<u64>().unwrap_or(0))
        .collect();
    let pre = rest
        .trim_start_matches('-')
        .split('+')
        .next()
        .unwrap_or("")
        .to_string();
    (numbers, pre)
}

/// 语义化版本比较：a > b 返回 1，相等返回 0，a < b 返回 -1。
/// 宽松规则（足够应付 GitHub release tag）：数字段逐级比较、缺省补 0；
/// 主体相同时，正式版 > 预发布版（`0.1.3` > `0.1.3-beta.1`），两段预发布按字典序比较。
fn compare_versions(a: &str, b: &str) -> i32 {
    let (pa, pre_a) = parse_version(a);
    let (pb, pre_b) = parse_version(b);
    for i in 0..pa.len().max(pb.len()) {
        let va = pa.get(i).copied().unwrap_or(0);
        let vb = pb.get(i).copied().unwrap_or(0);
        if va != vb {
            return if va > vb { 1 } else { -1 };
        }
    }
    match (pre_a.is_empty(), pre_b.is_empty()) {
        (true, true) => 0,
        // 正式版 > 预发布版
        (true, false) => 1,
        (false, true) => -1,
        (false, false) => match pre_a.cmp(&pre_b) {
            std::cmp::Ordering::Greater => 1,
            std::cmp::Ordering::Less => -1,
            std::cmp::Ordering::Equal => 0,
        },
    }
}

/// 检查 GitHub Releases 最新版本（限流 60 次/小时/IP，无认证）
/// 国内网络直连 api.github.com 不通时，自动回退到系统代理重试
#[tauri::command]
pub async fn check_for_update() -> Result<UpdateInfo, String> {
    let json = match fetch_latest_release(crate::api::build_http_client()?).await {
        Ok(v) => v,
        Err(_) => {
            // 直连失败（超时/连接重置等），尝试走系统代理（国内访问 GitHub 需要代理）
            fetch_latest_release(crate::api::build_proxy_http_client()?).await?
        }
    };
    // GitHub 无 release / 解析失败时 tag_name 可能是 null，不能当成「没有新版本」
    let raw_tag = json["tag_name"]
        .as_str()
        .map(normalize_version)
        .unwrap_or_default();
    let latest = if raw_tag.is_empty() {
        env!("CARGO_PKG_VERSION").to_string()
    } else {
        raw_tag
    };
    let url = json["html_url"].as_str().unwrap_or("").to_string();
    let current = env!("CARGO_PKG_VERSION").to_string();
    let has_update = compare_versions(&latest, &current) > 0;
    Ok(UpdateInfo {
        current,
        latest,
        url,
        has_update,
    })
}

/// 请求 GitHub 最新 release 接口，返回解析后的 JSON
async fn fetch_latest_release(client: &reqwest::Client) -> Result<serde_json::Value, String> {
    let resp = client
        .get("https://api.github.com/repos/PRHyzzza/stock-analysis/releases/latest")
        .header("Accept", "application/vnd.github+json")
        .header("User-Agent", "stock-analysis-updater")
        .send()
        .await
        .map_err(|e| format!("请求 GitHub API 失败: {}", e))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let hint = if status.as_u16() == 403 {
            "（GitHub API 限流或需要代理）"
        } else {
            ""
        };
        return Err(format!("GitHub API 返回 HTTP {}{}", status, hint));
    }
    resp.json()
        .await
        .map_err(|e| format!("解析更新数据失败: {}", e))
}

/// 获取大盘指数实时行情（上证/深证/创业板/沪深300/科创50/中证500）
#[tauri::command]
pub async fn get_market_indices() -> Result<Vec<MarketIndex>, String> {
    let codes = vec!["000001", "399001", "399006", "000300", "000688", "000905"];
    // 并行请求全部指数，避免串行等待拉高总延迟
    let results =
        futures_util::future::join_all(codes.iter().map(|code| fetch_index_quote(code))).await;

    let mut out = Vec::with_capacity(codes.len());
    for (code, res) in codes.iter().zip(results) {
        match res {
            Ok(index) => out.push(index),
            Err(e) => {
                eprintln!("获取指数 {} 失败: {}", code, e);
                // 兜底：确保前端始终收到所有指数条目，price=0 由前端展示为 "--"
                out.push(MarketIndex {
                    code: code.to_string(),
                    name: index_name(code).to_string(),
                    price: 0.0,
                    change: 0.0,
                    change_pct: 0.0,
                });
            }
        }
    }
    Ok(out)
}

/// 美元指数 vs 恒生指数 对比序列：恒指走腾讯 `hkHSI` 日线，美元走 FRED `DTWEXBGS`。
/// `from`/`to` 为 `YYYY-MM-DD`（区间 1/2/3/5/10 年由前端换算）。
/// 两路并行拉取，任一失败即整体报错（对比图缺一条线没有意义），前端保留旧图并标 stale。
#[tauri::command]
pub async fn get_usd_hsi_compare(from: String, to: String) -> Result<CompareSeries, String> {
    let (hsi_res, usd_res) = tokio::join!(
        fetch_index_daily_range("hkHSI", &from, &to),
        fetch_usd_index_history(&from, &to),
    );
    let hsi_items = hsi_res?;
    let usd = usd_res?;
    let hsi: Vec<DateClose> = hsi_items
        .into_iter()
        .map(|k| DateClose { date: k.date, close: k.close })
        .collect();
    let fetched_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    Ok(CompareSeries { hsi, usd, fetched_at })
}

/// 批量获取多只股票实时行情（腾讯批量接口，A 股一次请求，港股逐只）
#[tauri::command]
pub async fn get_stock_quotes_batch(codes: Vec<String>) -> Result<Vec<StockQuote>, String> {
    let quotes = fetch_stock_quotes_batch(&codes).await?;
    let quotes_for_db = quotes.clone();
    blocking("批量行情落库", move || {
        db::record_quotes(&quotes_for_db);
        Ok(())
    })
    .await?;
    Ok(quotes)
}

/// 搜索股票
#[tauri::command]
pub async fn search_stocks(
    keyword: String,
    api_key: Option<String>,
) -> Result<Vec<SearchResult>, String> {
    // 同花顺搜索返回规范 thscode / 交易所，能区分沪深北；无 Key 或失败回退腾讯联想
    if let Some(key) = fuyao_key(&api_key) {
        match fuyao::fetch_search(&keyword, key, 10).await {
            Ok(items) if !items.is_empty() => return Ok(items),
            Ok(_) => {}
            Err(e) => eprintln!("[fuyao] 搜索降级到腾讯: {e}"),
        }
    }
    fetch_search_results(&keyword).await
}

/// 获取个股主力资金流向
/// 优先使用腾讯 API，如果无数据则使用东方财富 API 作为备选
#[tauri::command]
pub async fn get_stock_money_flow(code: String) -> Result<MoneyFlow, String> {
    // 先尝试腾讯 API
    match fetch_money_flow(&code).await {
        Ok(flow) => {
            record_money_flow_blocking(code, flow.clone()).await;
            return Ok(flow);
        }
        Err(e) => {
            // 如果腾讯返回 NO_DATA，尝试东方财富
            if e == "NO_DATA" {
                let flow = fetch_money_flow_eastmoney(&code).await?;
                record_money_flow_blocking(code, flow.clone()).await;
                return Ok(flow);
            }
            return Err(e);
        }
    }
}

/// 资金流向落库是旁路：失败只打日志，不影响命令返回
async fn record_money_flow_blocking(code: String, flow: MoneyFlow) {
    if let Err(e) = blocking("资金流向落库", move || {
        db::record_money_flow(&code, &flow);
        Ok(())
    })
    .await
    {
        eprintln!("资金流向落库失败: {}", e);
    }
}

/// 获取个股资金流向历史（近 N 个交易日主力/各档净流入，单位：万元）
#[tauri::command]
pub async fn get_stock_money_flow_history(
    code: String,
    limit: Option<u32>,
) -> Result<Vec<MoneyFlowHistoryItem>, String> {
    let items = fetch_money_flow_history(&code, limit.unwrap_or(30)).await?;
    let items_for_db = items.clone();
    blocking("资金流向历史落库", move || {
        db::record_money_flow_history(&code, &items_for_db);
        Ok(())
    })
    .await?;
    Ok(items)
}

/// 获取热榜数据
#[tauri::command]
pub async fn get_hot_list(api_key: Option<String>) -> Result<HotListData, String> {
    // 官方榜单替代抓 10jqka 页面；官方挂了/无 Key 时回退旧实现
    if let Some(key) = fuyao_key(&api_key) {
        match fuyao::fetch_hot_list(key, 50).await {
            Ok(v) if !v.stock_list.is_empty() => return Ok(v),
            Ok(_) => {}
            Err(e) => eprintln!("[fuyao] 热榜降级到 10jqka: {e}"),
        }
    }
    fetch_hot_list().await
}

/// 获取当日市场情绪（涨停统计 + 连板高度 + 涨停题材热度 + 跌停家数）
///
/// 短线/超短线的「环境温度」：日 K 只说明个股最近强不强，这里说明今天的钱往哪儿走。
/// 无 Key 时直接报错由前端降级——**不要**返回一份全 0 的空情绪，那会被当成「今天没有涨停」。
#[tauri::command]
pub async fn get_market_sentiment(
    date: Option<String>,
    api_key: Option<String>,
) -> Result<MarketSentiment, String> {
    let key = fuyao_key(&api_key)
        .ok_or_else(|| "[NO_API_KEY] 未配置同花顺 API Key，情绪数据不可用".to_string())?;
    fuyao::fetch_market_sentiment(date.as_deref(), key).await
}

/// 获取近 30 个交易日的连板梯队（含「次日是否继续封板」，用于算晋级率）
#[tauri::command]
pub async fn get_limit_up_ladder(api_key: Option<String>) -> Result<LimitUpLadder, String> {
    let key = fuyao_key(&api_key)
        .ok_or_else(|| "[NO_API_KEY] 未配置同花顺 API Key，连板梯队不可用".to_string())?;
    fuyao::fetch_limit_up_ladder(key).await
}

/// 获取 A 股交易日历（同花顺 Fuyao，近一年，yyyy-MM-dd 升序）
/// 用于替代前端的"周一~周五"硬编码，识别法定节假日与调休
#[tauri::command]
pub async fn get_trading_calendar(api_key: String) -> Result<Vec<String>, String> {
    let key = api_key.trim();
    if key.is_empty() {
        return Err("[NO_API_KEY] 未配置同花顺 API Key".to_string());
    }
    fetch_trading_days(key).await
}

/// 调用 LLM（兼容 DeepSeek / OpenAI）
#[tauri::command]
pub async fn call_llm(
    api_key: String,
    model: String,
    messages: serde_json::Value,
    tools: serde_json::Value,
    reasoning_effort: Option<String>,
    thinking_enabled: Option<bool>,
    max_tokens: Option<u32>,
) -> Result<serde_json::Value, String> {
    let re = reasoning_effort.as_deref().unwrap_or("high");
    let te = thinking_enabled.unwrap_or(true);
    call_llm_api(&api_key, &model, &messages, &tools, re, te, max_tokens).await
}

/// 流式调用 LLM（通过 Tauri 事件推送结果）
#[tauri::command]
pub async fn call_llm_stream(
    app_handle: tauri::AppHandle,
    stream_id: String,
    api_key: String,
    model: String,
    messages: serde_json::Value,
    tools: serde_json::Value,
    reasoning_effort: Option<String>,
    thinking_enabled: Option<bool>,
    max_tokens: Option<u32>,
) -> Result<(), String> {
    let re = reasoning_effort.as_deref().unwrap_or("high");
    let te = thinking_enabled.unwrap_or(true);
    crate::api::call_llm_stream(
        app_handle, &stream_id, &api_key, &model, &messages, &tools, re, te, max_tokens,
    )
    .await
}

// ──────────────────────────────────────────
// Web 搜索与网页抓取
// ──────────────────────────────────────────

/// 网页搜索（东方财富新闻库，按时间倒序返回最新财经新闻）
#[tauri::command]
pub async fn web_search(
    query: String,
    max_results: Option<usize>,
) -> Result<Vec<crate::api::WebSearchResult>, String> {
    crate::api::web_search(&query, max_results.unwrap_or(10)).await
}

/// 网页抓取（获取指定 URL 的纯文本内容）
#[tauri::command]
pub async fn web_fetch(url: String) -> Result<String, String> {
    crate::api::web_fetch(&url).await
}

// ──────────────────────────────────────────
// 问财智能选股
// ──────────────────────────────────────────

/// 问财共享兜底 token（服务端公开会话凭证，源码可见；用户未配置时使用。
/// 优先从前端传参传入用户自己的 token，避免长期依赖共享凭证）
const IWENCAI_DEFAULT_TOKEN: &str = "0ac9879417859978476843866";

/// 问财自然语言选股（get-robot-data）
/// `v` 为 chameleon.js 生成的 Cookie 值（前端 WebView 执行后获取），有效约 30 分钟
#[tauri::command]
pub async fn get_iwencai_robot(
    question: String,
    page: Option<i64>,
    perpage: Option<i64>,
    v: String,
    token: Option<String>,
) -> Result<crate::api::iwencai::IwencaiRobotData, String> {
    crate::api::iwencai::fetch_iwencai_robot(
        &question,
        page.unwrap_or(1),
        perpage.unwrap_or(50),
        &v,
        token.as_deref().unwrap_or(IWENCAI_DEFAULT_TOKEN),
    )
    .await
}

/// 问财服务端翻页（render 网关；`context` 来自首屏响应的 `meta.extra`）
#[tauri::command]
pub async fn get_iwencai_page(
    context: serde_json::Value,
    page: Option<i64>,
    perpage: Option<i64>,
    v: String,
) -> Result<crate::api::iwencai::IwencaiRobotData, String> {
    crate::api::iwencai::fetch_iwencai_page(
        &context,
        page.unwrap_or(1),
        perpage.unwrap_or(100),
        &v,
    )
    .await
}

// ──────────────────────────────────────────
// 本地历史库（SQLite）
// ──────────────────────────────────────────

/// 落提醒事件（通知成功发送后回传，不去重：同一提醒多次触发是有效信息）
#[tauri::command]
pub async fn record_alert_events(events: Vec<AlertEventInput>) -> Result<usize, String> {
    blocking("提醒事件落库", move || {
        db::record_alert_events(&events)
    })
    .await
}

/// 落自选变更（action: add / remove）
#[tauri::command]
pub async fn record_watchlist_change(
    action: String,
    code: String,
    name: String,
) -> Result<(), String> {
    blocking("自选变更落库", move || {
        db::record_watchlist_change(&action, &code, &name)
    })
    .await
}

/// 读取本地历史 K 线（由 get_stock_kline 落库；本地不足时返回已有部分，由前端决定是否补拉）
#[tauri::command]
pub async fn get_kline_history(
    code: String,
    period: String,
    limit: Option<u32>,
) -> Result<Vec<KlineItem>, String> {
    blocking("读取历史 K 线", move || {
        db::query_kline(&code, &period, limit.unwrap_or(500))
    })
    .await
}

/// 列出本地库中某周期至少有 `min_bars` 根 K 线的代码（一目选股扫描候选池）
#[tauri::command]
pub async fn get_kline_codes(
    period: Option<String>,
    min_bars: Option<i64>,
) -> Result<Vec<KlineCodeInfo>, String> {
    let period = crate::api::tencent::normalize_period(period.as_deref().unwrap_or("day"))?;
    let min_bars = min_bars.unwrap_or_else(|| 78).clamp(1, 2000);
    blocking("读取 K 线代码", move || {
        db::kline_codes(&period, min_bars)
    })
    .await
}

/// 本地历史库概况（行数 / 日期范围 / 文件大小）
#[tauri::command]
pub async fn get_db_stats() -> Result<DbStats, String> {
    blocking("读取库概况", db::stats).await
}

/// 同步同花顺全市场日 K dump（约 180MB），前复权后写入本地历史库
#[tauri::command]
pub async fn sync_market_dump(
    api_key: Option<String>,
    app_handle: tauri::AppHandle,
) -> Result<MarketDumpSummary, String> {
    let key = fuyao_key(&api_key)
        .ok_or_else(|| "未配置同花顺 API Key，请在「设置」里填写".to_string())?
        .to_string();
    let dir = app_handle
        .path()
        .app_data_dir()
        .map_err(|e| format!("获取 app data dir 失败: {}", e))?;
    fs::create_dir_all(&dir).map_err(|e| format!("创建数据目录失败: {}", e))?;
    let daily_path = dir.join("market-dump-daily-k.parquet");
    let adj_path = dir.join("market-dump-adjustment-factors.parquet");

    // 复权因子先下：dump 是未复权价，缺因子就别继续，否则库里会混进两套价格基准
    let adj_url = market_dump::fetch_download_url("adjustment-factors", &key).await?;
    let handle = app_handle.clone();
    market_dump::download(&adj_url, &adj_path, move |done, total| {
        emit_dump_progress(&handle, "download", done, total);
    })
    .await?;
    let adj_for_parse = adj_path.clone();
    let events = blocking("解析复权因子", move || market_dump::load_events(&adj_for_parse)).await?;
    let _ = fs::remove_file(&adj_path);

    let url = market_dump::fetch_download_url("daily-k", &key).await?;
    let handle = app_handle.clone();
    market_dump::download(&url, &daily_path, move |done, total| {
        emit_dump_progress(&handle, "download", done, total);
    })
    .await?;

    let handle = app_handle.clone();
    let daily_for_import = daily_path.clone();
    let result = blocking("导入全市场日K", move || {
        market_dump::import_daily(&daily_for_import, &events, |batch, done, total| {
            emit_dump_progress(&handle, "import", done, total);
            db::import_kline_batch("day", &batch).map(|_| ())
        })
    })
    .await;

    // 不保留临时文件：下次同步重新取最新快照与新的预签名链接
    let _ = fs::remove_file(&daily_path);
    let _ = fs::remove_file(&adj_path);
    result
}

/// 全市场 dump 的进度事件（前端 `market-dump-progress`）
fn emit_dump_progress(handle: &tauri::AppHandle, phase: &str, done: u64, total: u64) {
    let _ = handle.emit(
        "market-dump-progress",
        MarketDumpProgress {
            phase: phase.to_string(),
            done,
            total,
        },
    );
}

// ──────────────────────────────────────────
// 同花顺扩展数据（Key 必填，无 Key 抛 [NO_API_KEY] 由前端/工具如实报错）
// ──────────────────────────────────────────

/// 取必填的同花顺 Key（与 fuyao_key 分工：可选降级用 fuyao_key，扩展数据无 Key 直接报错）
fn require_fuyao_key<'a>(api_key: &'a Option<String>, what: &str) -> Result<&'a str, String> {
    fuyao_key(api_key)
        .ok_or_else(|| format!("[NO_API_KEY] 未配置同花顺 API Key，{}不可用", what))
}

/// 当日个股异动解读（codes 为空取当日全部；否则按股票批量查，≤50 只）
#[tauri::command]
pub async fn get_anomaly_analysis(
    codes: Option<Vec<String>>,
    api_key: Option<String>,
) -> Result<Vec<AnomalyItem>, String> {
    let key = require_fuyao_key(&api_key, "异动解读")?;
    fuyao::fetch_anomaly_analysis(codes.as_deref().unwrap_or(&[]), key).await
}

/// 龙虎榜榜单（board_type: all / org / hot_money；date 缺省取最近交易日）
#[tauri::command]
pub async fn get_dragon_tiger_list(
    date: Option<String>,
    board_type: Option<String>,
    api_key: Option<String>,
) -> Result<DragonTigerData, String> {
    let key = require_fuyao_key(&api_key, "龙虎榜")?;
    fuyao::fetch_dragon_tiger(date.as_deref(), board_type.as_deref(), key).await
}

/// 批量估值快照（PE TTM/MRQ、PB、PS、PCF）
#[tauri::command]
pub async fn get_stock_valuations(
    codes: Vec<String>,
    api_key: Option<String>,
) -> Result<Vec<ValuationItem>, String> {
    let key = require_fuyao_key(&api_key, "估值快照")?;
    fuyao::fetch_valuations(&codes, key).await
}

/// 财务指标（成长/盈利/偿债/营运/现金流；report 缺省取最近披露期）
#[tauri::command]
pub async fn get_financial_indicators(
    code: String,
    report: Option<String>,
    api_key: Option<String>,
) -> Result<FinancialIndicators, String> {
    let key = require_fuyao_key(&api_key, "财务指标")?;
    fuyao::fetch_financial_indicators(&code, report.as_deref(), key).await
}

/// 个股反查所属行业/概念/地域/特色板块
#[tauri::command]
pub async fn get_stock_sectors(
    codes: Vec<String>,
    kind: Option<String>,
    api_key: Option<String>,
) -> Result<Vec<StockSectors>, String> {
    let key = require_fuyao_key(&api_key, "所属板块")?;
    fuyao::fetch_stock_sectors(&codes, kind.as_deref(), key).await
}

/// 同花顺板块/指数日 K（用于相对强度）
#[tauri::command]
pub async fn get_ths_index_kline(
    thscode: String,
    limit: Option<u32>,
    api_key: Option<String>,
) -> Result<Vec<KlineItem>, String> {
    let key = require_fuyao_key(&api_key, "板块指数K线")?;
    fuyao::fetch_index_kline(&thscode, limit.unwrap_or(140), key).await
}

/// 板块行情列表（目录 + 最新快照；kind 缺省 industry）
#[tauri::command]
pub async fn get_sector_board(
    kind: Option<String>,
    api_key: Option<String>,
) -> Result<Vec<SectorBoardItem>, String> {
    let key = require_fuyao_key(&api_key, "板块行情")?;
    fuyao::fetch_sector_board(kind.as_deref(), key).await
}

/// 板块成分股
#[tauri::command]
pub async fn get_sector_constituents(
    thscode: String,
    api_key: Option<String>,
) -> Result<Vec<SectorConstituent>, String> {
    let key = require_fuyao_key(&api_key, "板块成分股")?;
    fuyao::fetch_sector_constituents(&thscode, key).await
}

/// 个股公告列表
#[tauri::command]
pub async fn get_stock_notices(
    code: String,
    limit: Option<u32>,
    api_key: Option<String>,
) -> Result<Vec<NoticeItem>, String> {
    let key = require_fuyao_key(&api_key, "公告")?;
    fuyao::fetch_stock_notices(&code, limit.unwrap_or(10), key).await
}

/// 公告详情与结构化解读
#[tauri::command]
pub async fn get_notice_detail(
    seq: String,
    api_key: Option<String>,
) -> Result<NoticeDetail, String> {
    let key = require_fuyao_key(&api_key, "公告详情")?;
    fuyao::fetch_notice_detail(&seq, key).await
}

/// 个股分时资讯
#[tauri::command]
pub async fn get_stock_news(
    code: String,
    limit: Option<u32>,
    api_key: Option<String>,
) -> Result<Vec<NewsItem>, String> {
    let key = require_fuyao_key(&api_key, "个股资讯")?;
    fuyao::fetch_stock_news(&code, limit.unwrap_or(10), key).await
}

/// A 股集合竞价快照（stage: live / final）
#[tauri::command]
pub async fn get_auction_snapshot(
    codes: Vec<String>,
    stage: Option<String>,
    api_key: Option<String>,
) -> Result<Vec<AuctionItem>, String> {
    let key = require_fuyao_key(&api_key, "集合竞价快照")?;
    fuyao::fetch_auction_snapshot(&codes, stage.as_deref(), key).await
}

/// 集合竞价机会筛选
#[tauri::command]
pub async fn get_auction_opportunities(
    date: Option<String>,
    limit: Option<u32>,
    api_key: Option<String>,
) -> Result<Vec<AuctionOpportunity>, String> {
    let key = require_fuyao_key(&api_key, "集合竞价机会")?;
    fuyao::fetch_auction_opportunities(date.as_deref(), limit.unwrap_or(20), key).await
}

/// 当前严重异动 / 重点监控记录
#[tauri::command]
pub async fn get_abnormal_monitor(
    api_key: Option<String>,
) -> Result<Vec<AbnormalMonitorItem>, String> {
    let key = require_fuyao_key(&api_key, "异动监控")?;
    fuyao::fetch_abnormal_monitor(key).await
}

/// 热榜飙升榜（period: day / hour）
#[tauri::command]
pub async fn get_skyrocket_list(
    period: Option<String>,
    api_key: Option<String>,
) -> Result<HotListData, String> {
    let key = require_fuyao_key(&api_key, "飙升榜")?;
    fuyao::fetch_skyrocket_list(key, 50, period.as_deref()).await
}

/// 历史热股榜（date 缺省取昨日）
#[tauri::command]
pub async fn get_hot_history(
    date: Option<String>,
    api_key: Option<String>,
) -> Result<Vec<HotRankItem>, String> {
    let key = require_fuyao_key(&api_key, "历史热股榜")?;
    fuyao::fetch_hot_history(date.as_deref(), key).await
}

/// 个股热榜排名走势（最近 days 个自然日）
#[tauri::command]
pub async fn get_hot_rank_trend(
    code: String,
    days: Option<u32>,
    api_key: Option<String>,
) -> Result<Vec<HotRankPoint>, String> {
    let key = require_fuyao_key(&api_key, "热榜排名走势")?;
    fuyao::fetch_hot_rank_trend(&code, days.unwrap_or(14), key).await
}

/// 个股分红送转事件（K 线除权标记）
#[tauri::command]
pub async fn get_dividend_events(
    code: String,
    api_key: Option<String>,
) -> Result<Vec<DividendEvent>, String> {
    let key = require_fuyao_key(&api_key, "复权事件")?;
    fuyao::fetch_dividend_events(&code, key).await
}

#[cfg(test)]
mod version_tests {
    use super::*;

    #[test]
    fn compares_numeric_segments() {
        assert_eq!(compare_versions("0.1.3", "0.1.2"), 1);
        assert_eq!(compare_versions("0.1.2", "0.1.3"), -1);
        assert_eq!(compare_versions("0.1.3", "0.1.3"), 0);
        assert_eq!(compare_versions("0.2.0", "0.1.99"), 1);
        assert_eq!(compare_versions("10.0.0", "9.9.9"), 1);
        assert_eq!(compare_versions("0.1.4", "0.1.3"), 1);
        assert_eq!(compare_versions("0.1.3", "0.1.4"), -1);
        assert_eq!(compare_versions("1.0.0", "1.0.0"), 0);
    }

    #[test]
    fn treats_v_prefix_and_missing_segments_as_equal() {
        assert_eq!(compare_versions("v0.1.3", "v0.1.3"), 0);
        assert_eq!(compare_versions("v0.1.3", "0.1.3.0"), 0);
        assert_eq!(compare_versions(" V0.1.3 ", "0.1.3"), 0);
        // 长度不同按缺位补 0 比较
        assert_eq!(compare_versions("1.2", "1.2.0"), 0);
        assert_eq!(compare_versions("1.2.1", "1.2"), 1);
        // 一侧带 v 前缀不得让该侧整段被丢弃（旧实现 0.2.0 < v0.1.3 的根因）
        assert_eq!(compare_versions("0.2.0", "v0.1.3"), 1);
        assert_eq!(compare_versions("v0.2.0", "0.1.3"), 1);
    }

    #[test]
    fn prerelease_is_lower_than_stable() {
        assert_eq!(compare_versions("0.1.3-beta.1", "0.1.3"), -1);
        assert_eq!(compare_versions("0.1.3", "0.1.3-beta.1"), 1);
        assert_eq!(compare_versions("0.1.4-beta.1", "0.1.3"), 1);
        assert_eq!(compare_versions("0.1.3-rc.1", "0.1.3-beta.2"), 1);
        assert_eq!(compare_versions("0.1.3+build7", "0.1.3"), 0);
        assert_eq!(compare_versions("1.0.0-beta", "1.0.0"), -1);
    }

    #[test]
    fn garbage_segment_does_not_shift_later_segments() {
        // 旧实现把 "x" 过滤掉，导致 0.2.x 与 0.1.99 被误判为相等
        assert_eq!(compare_versions("0.2.x", "0.1.99"), 1);
        assert_eq!(compare_versions("", "0.0.0"), 0);
        assert_eq!(compare_versions("", "0.0.1"), -1);
    }

    #[test]
    fn index_name_covers_known_indices() {
        assert_eq!(index_name("000001"), "上证指数");
        assert_eq!(index_name("399006"), "创业板指");
        assert_eq!(index_name("999999"), "未知指数");
    }

    #[test]
    fn index_names_are_all_non_empty() {
        for code in ["000001", "399001", "399006", "000300", "000688", "000905"] {
            assert!(!index_name(code).is_empty(), "{} 名称不应为空", code);
        }
    }
}
