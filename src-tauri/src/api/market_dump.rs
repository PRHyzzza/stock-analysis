/// 同花顺全市场数据导出（Parquet dump）
///
/// 与 `prices/historical` 的单只接口互补：dump 一次给全市场 10 年日 K（约 180MB），
/// 适合一键填充本地历史库；逐只拉 5,000+ 只必然被限流。
///
/// 口径：
/// - dump 价格是**未复权**（`adjusted=none`）。落库前用复权因子事件流在本地做前复权，
///   与库内 `prices/historical?adjust=forward` 的 K 线保持同一价格基准（同花顺加减法口径）
/// - `volume` 股 → 手（÷100）；`turnover` 是真实成交额（元），直接保留
/// - 只收 6 位 A 股，其它标的跳过
/// - 下载链接是 5 分钟有效的 S3 预签名地址，只能当场用，不能缓存
///
/// shortcut: 只接全量 `daily-k`，未接 10 日增量 `daily-k-10d`；需要每日增量时再加
use std::collections::HashMap;
use std::fs::File;
use std::io::Write;
use std::path::Path;
use std::time::Duration;

use parquet::file::reader::{FileReader, SerializedFileReader};
use parquet::record::{Field, Row};

use crate::types::{KlineItem, MarketDumpSummary};

use super::fuyao;

/// 每个标的缓冲的日 K 根数上限（10 年约 2,500 根，32KB 左右）
const MAX_BARS_PER_CODE: usize = 4000;
/// 单次写库的根数：批越小锁库时间越短，但事务开销越大
const BATCH_ROWS: usize = 20_000;
/// 下载进度回调的最小间隔字节数（避免每 16KB 发一次事件）
const PROGRESS_STEP: u64 = 4 * 1024 * 1024;

/// 一条除权事件（复权因子 dump 的一行）
#[derive(Debug, Clone, Copy)]
pub struct AdjustEvent {
    /// 除权除息日（毫秒，Asia/Shanghai 零点）
    pub ex_ms: i64,
    /// 每股现金分红（税前）
    pub dividend: f64,
    /// 每股送股比例
    pub bonus: f64,
    /// 配股比例
    pub allot_ratio: f64,
    /// 配股价格
    pub allot_price: f64,
}

/// 取 dump 的预签名下载地址（`daily-k` / `adjustment-factors`）
pub async fn fetch_download_url(kind: &str, api_key: &str) -> Result<String, String> {
    let path = match kind {
        "daily-k" | "adjustment-factors" => kind,
        _ => return Err(format!("不支持的数据 dump: {}", kind)),
    };
    let url = format!(
        "{}/api/dump/market-dumps/{}/download-url",
        fuyao::BASE,
        path
    );
    let resp = super::build_http_client()?
        .get(&url)
        .header("X-api-key", api_key)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| format!("获取数据 dump 下载地址失败: {}", e))?;
    let body = super::read_json(resp, "数据 dump 下载地址").await?;
    let code = body["code"].as_i64().unwrap_or(-1);
    if code != 0 {
        let msg = body["message"].as_str().unwrap_or("");
        return Err(fuyao::map_code(code, msg, "数据 dump"));
    }
    body["data"]["presigned_url"]
        .as_str()
        .map(str::to_string)
        .ok_or_else(|| "数据 dump 下载地址为空".to_string())
}

/// 流式下载到 `path`（先写 `.part`，完整落盘后再改名，避免中断留下半截文件）
pub async fn download<F>(url: &str, path: &Path, mut progress: F) -> Result<(), String>
where
    F: FnMut(u64, u64),
{
    // dump 是 183MB 级文件，不能复用 15s 总超时的行情客户端
    let client = reqwest::Client::builder()
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36")
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(Duration::from_secs(60))
        .no_proxy()
        .build()
        .map_err(|e| format!("创建下载客户端失败: {}", e))?;

    let mut resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("下载数据 dump 失败: {}", e))?;
    if !resp.status().is_success() {
        return Err(format!("下载数据 dump 失败: HTTP {}", resp.status()));
    }
    let total = resp.content_length().unwrap_or(0);
    let tmp = path.with_extension("part");
    let mut file = File::create(&tmp).map_err(|e| format!("创建 dump 临时文件失败: {}", e))?;
    let mut done = 0u64;
    let mut last = 0u64;
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("下载数据 dump 中断: {}", e))?
    {
        file.write_all(&chunk)
            .map_err(|e| format!("写入 dump 失败: {}", e))?;
        done += chunk.len() as u64;
        if done - last >= PROGRESS_STEP || (total > 0 && done >= total) {
            last = done;
            progress(done, total);
        }
    }
    file.flush().map_err(|e| format!("写入 dump 失败: {}", e))?;
    drop(file);
    // Windows 上 rename 不覆盖已存在的文件：上次崩溃可能留下旧文件
    let _ = std::fs::remove_file(path);
    std::fs::rename(&tmp, path).map_err(|e| format!("保存 dump 失败: {}", e))?;
    progress(done, total.max(done));
    Ok(())
}

/// 解析复权因子 dump（事件按除权日升序）
pub fn load_events(path: &Path) -> Result<HashMap<String, Vec<AdjustEvent>>, String> {
    let file = File::open(path).map_err(|e| format!("打开复权因子 dump 失败: {}", e))?;
    let reader =
        SerializedFileReader::new(file).map_err(|e| format!("读取复权因子 dump 失败: {}", e))?;
    let iter = reader
        .get_row_iter(None)
        .map_err(|e| format!("遍历复权因子 dump 失败: {}", e))?;

    let mut out: HashMap<String, Vec<AdjustEvent>> = HashMap::new();
    for row in iter {
        let row = row.map_err(|e| format!("解析复权因子行失败: {}", e))?;
        let mut code = String::new();
        let mut event = AdjustEvent {
            ex_ms: 0,
            dividend: 0.0,
            bonus: 0.0,
            allot_ratio: 0.0,
            allot_price: 0.0,
        };
        let mut has_date = false;
        for (name, field) in row.get_column_iter() {
            match (name.as_str(), field) {
                ("thscode", Field::Str(s)) => code = fuyao::ticker_of(s).to_string(),
                ("ex_date_ms", Field::Long(v)) => {
                    event.ex_ms = *v;
                    has_date = true;
                }
                ("dividend_per_share", Field::Double(v)) => event.dividend = *v,
                ("per_share_bonus", Field::Double(v)) => event.bonus = *v,
                ("allotment_ratio", Field::Double(v)) => event.allot_ratio = *v,
                ("allotment_price", Field::Double(v)) => event.allot_price = *v,
                _ => {}
            }
        }
        if code.len() == 6 && has_date {
            out.entry(code).or_default().push(event);
        }
    }
    for events in out.values_mut() {
        events.sort_by_key(|e| e.ex_ms);
    }
    Ok(out)
}

/// 单行日 K（纯函数，便于单测）
fn parse_daily_row(row: &Row) -> Option<(String, KlineItem)> {
    let mut code = String::new();
    let mut date_ms = None;
    let (mut open, mut high, mut low, mut close) = (0.0, 0.0, 0.0, 0.0);
    let (mut volume, mut turnover) = (0.0, 0.0);
    for (name, field) in row.get_column_iter() {
        match (name.as_str(), field) {
            ("thscode", Field::Str(s)) => code = fuyao::ticker_of(s).to_string(),
            ("date_ms", Field::Long(v)) => date_ms = Some(*v),
            ("open_price", Field::Double(v)) => open = *v,
            ("high_price", Field::Double(v)) => high = *v,
            ("low_price", Field::Double(v)) => low = *v,
            ("close_price", Field::Double(v)) => close = *v,
            ("volume", Field::Double(v)) => volume = *v,
            ("turnover", Field::Double(v)) => turnover = *v,
            _ => {}
        }
    }
    let date_ms = date_ms?;
    if code.len() != 6 || !code.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    Some((
        code,
        KlineItem {
            date: fuyao::date_from_ms(date_ms),
            open,
            close,
            high,
            low,
            volume: volume / 100.0,
            turnover,
        },
    ))
}

/// 对单只股票的原始日 K 做前复权（纯函数，`events` 必须按除权日升序）
///
/// 同花顺口径是**加减法**，不是比例法（实测 `prices/historical?adjust=forward`
/// 与「原始价 − 累计分红」逐分对齐）：
///   除权后价格 = (原价 − 每股分红 + 配股价×配股比例) / (1 + 送股比例 + 配股比例)
/// 事件按时间从早到晚依次作用于**除权日之前**的所有 K 线；除权日当天及之后不动。
/// 事件早于数据窗口时无从判断前收盘，直接跳过（窗口内的 K 线本就不需要它调整）。
pub fn forward_adjusted(bars: &[KlineItem], events: &[AdjustEvent]) -> Vec<KlineItem> {
    let mut out = bars.to_vec();
    for event in events {
        let ex_date = fuyao::date_from_ms(event.ex_ms);
        let idx = out.partition_point(|b| b.date < ex_date);
        if idx == 0 {
            continue;
        }
        let denom = 1.0 + event.bonus + event.allot_ratio;
        if !(denom > 0.0) {
            continue;
        }
        let allot = event.allot_price * event.allot_ratio;
        for bar in &mut out[..idx] {
            bar.open = (bar.open - event.dividend + allot) / denom;
            bar.close = (bar.close - event.dividend + allot) / denom;
            bar.high = (bar.high - event.dividend + allot) / denom;
            bar.low = (bar.low - event.dividend + allot) / denom;
        }
    }
    out
}

/// 把一只股票缓冲的日 K 复权后放进待写批次
fn flush_code(
    code: &str,
    bars: &mut Vec<KlineItem>,
    events: &HashMap<String, Vec<AdjustEvent>>,
    pending: &mut Vec<(String, KlineItem)>,
    summary: &mut MarketDumpSummary,
) {
    if bars.is_empty() {
        return;
    }
    bars.sort_by(|a, b| a.date.cmp(&b.date));
    bars.dedup_by(|a, b| a.date == b.date);
    let adjusted = match events.get(code) {
        Some(list) if !list.is_empty() => forward_adjusted(bars, list),
        _ => std::mem::take(bars),
    };
    let mut kept = 0i64;
    for bar in adjusted {
        if bar.date.is_empty() || bar.close <= 0.0 {
            continue;
        }
        if summary.first_date.is_empty() || bar.date < summary.first_date {
            summary.first_date = bar.date.clone();
        }
        if bar.date > summary.last_date {
            summary.last_date = bar.date.clone();
        }
        pending.push((code.to_string(), bar));
        kept += 1;
    }
    if kept > 0 {
        summary.codes += 1;
        summary.rows += kept;
    }
    bars.clear();
}

/// 解析全市场日 K dump，按批交给调用方写库
///
/// `write_batch(rows, done_rows, total_rows)` 每批调用一次；批大小约 `BATCH_ROWS`。
/// 股票在 dump 中按 (thscode, date_ms) 连续升序排列，因此只需保留当前一只的缓冲。
pub fn import_daily<F>(
    path: &Path,
    events: &HashMap<String, Vec<AdjustEvent>>,
    mut write_batch: F,
) -> Result<MarketDumpSummary, String>
where
    F: FnMut(Vec<(String, KlineItem)>, u64, u64) -> Result<(), String>,
{
    let file = File::open(path).map_err(|e| format!("打开日K dump 失败: {}", e))?;
    let reader =
        SerializedFileReader::new(file).map_err(|e| format!("读取日K dump 失败: {}", e))?;
    let total = reader.metadata().file_metadata().num_rows().max(0) as u64;
    let iter = reader
        .get_row_iter(None)
        .map_err(|e| format!("遍历日K dump 失败: {}", e))?;

    let mut summary = MarketDumpSummary::default();
    let mut cur_code = String::new();
    let mut bars: Vec<KlineItem> = Vec::new();
    let mut pending: Vec<(String, KlineItem)> = Vec::new();
    let mut processed = 0u64;

    for row in iter {
        let row = row.map_err(|e| format!("解析日K 行失败: {}", e))?;
        processed += 1;
        let Some((code, bar)) = parse_daily_row(&row) else {
            continue;
        };
        if code != cur_code {
            if !cur_code.is_empty() {
                flush_code(&cur_code, &mut bars, events, &mut pending, &mut summary);
            }
            cur_code = code;
        }
        if bars.len() < MAX_BARS_PER_CODE {
            bars.push(bar);
        }
        if pending.len() >= BATCH_ROWS {
            write_batch(std::mem::take(&mut pending), processed, total)?;
        }
    }
    if !cur_code.is_empty() {
        flush_code(&cur_code, &mut bars, events, &mut pending, &mut summary);
    }
    if !pending.is_empty() {
        write_batch(std::mem::take(&mut pending), processed, total)?;
    }
    if summary.rows == 0 {
        return Err("日K dump 没有可导入的 A 股数据".to_string());
    }
    Ok(summary)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bar(date: &str, close: f64) -> KlineItem {
        KlineItem {
            date: date.to_string(),
            open: close,
            close,
            high: close,
            low: close,
            volume: 100.0,
            turnover: 1000.0,
        }
    }

    /// 2024-05-22 00:00 +08:00
    const EX_0522: i64 = 1_716_307_200_000;

    #[test]
    fn 前复权只调整除权日之前的K线() {
        let bars = vec![
            bar("2024-05-20", 10.0),
            bar("2024-05-21", 11.0),
            bar("2024-05-22", 9.8),
        ];
        let events = vec![AdjustEvent {
            ex_ms: EX_0522,
            dividend: 1.0,
            bonus: 0.0,
            allot_ratio: 0.0,
            allot_price: 0.0,
        }];
        let out = forward_adjusted(&bars, &events);
        // 同花顺加减法：除权日前的 K 线直接减每股分红
        assert!((out[0].close - 9.0).abs() < 1e-9);
        assert!((out[1].close - 10.0).abs() < 1e-9);
        assert!((out[2].close - 9.8).abs() < 1e-9, "除权日当天不调整");
        assert_eq!(out[0].volume, 100.0, "成交量不随价格复权");
        assert_eq!(out[0].turnover, 1000.0, "成交额不随价格复权");
    }

    #[test]
    fn 前复权叠加送股配股与多次事件() {
        // 2024-05-21 收盘 10，次日除权：送 1 股、配 0.1 股 @ 5 元、分红 0.2
        let bars = vec![
            bar("2024-05-20", 9.0),
            bar("2024-05-21", 10.0),
            bar("2024-05-22", 5.0),
        ];
        let events = vec![
            // 更早的事件早于数据窗口，应跳过
            AdjustEvent {
                ex_ms: 1_600_000_000_000,
                dividend: 1.0,
                bonus: 1.0,
                allot_ratio: 0.0,
                allot_price: 0.0,
            },
            AdjustEvent {
                ex_ms: EX_0522,
                dividend: 0.2,
                bonus: 1.0,
                allot_ratio: 0.1,
                allot_price: 5.0,
            },
        ];
        let out = forward_adjusted(&bars, &events);
        let denom = 1.0 + 1.0 + 0.1;
        assert!((out[0].close - (9.0 - 0.2 + 5.0 * 0.1) / denom).abs() < 1e-9);
        assert!((out[1].close - (10.0 - 0.2 + 5.0 * 0.1) / denom).abs() < 1e-9);
        assert!((out[2].close - 5.0).abs() < 1e-9);
    }

    #[test]
    fn 多次事件按时间顺序依次作用() {
        // 先送股（05-22）再分红（05-23）：早于两个事件的 K 线依次变换
        let bars = vec![bar("2024-05-20", 10.0), bar("2024-05-23", 6.0)];
        let events = vec![
            AdjustEvent {
                ex_ms: EX_0522,
                dividend: 0.0,
                bonus: 1.0,
                allot_ratio: 0.0,
                allot_price: 0.0,
            },
            AdjustEvent {
                ex_ms: EX_0522 + 86_400_000,
                dividend: 1.0,
                bonus: 0.0,
                allot_ratio: 0.0,
                allot_price: 0.0,
            },
        ];
        let out = forward_adjusted(&bars, &events);
        assert!(
            (out[0].close - (10.0 / 2.0 - 1.0)).abs() < 1e-9,
            "送股后 5，再减分红 1"
        );
        assert!(
            (out[1].close - 6.0).abs() < 1e-9,
            "05-23 当天已是除权后价格"
        );
    }

    #[test]
    fn 事件早于首根K线时不做任何调整() {
        let bars = vec![bar("2024-05-20", 10.0), bar("2024-05-21", 11.0)];
        let events = vec![AdjustEvent {
            ex_ms: 1_600_000_000_000,
            dividend: 1.0,
            bonus: 1.0,
            allot_ratio: 0.0,
            allot_price: 0.0,
        }];
        let out = forward_adjusted(&bars, &events);
        assert_eq!(out[0].close, 10.0);
        assert_eq!(out[1].close, 11.0);
    }

    #[test]
    fn 解析dump行换算成交量并保留成交额() {
        let row = Row::new(vec![
            ("thscode".to_string(), Field::Str("600519.SH".to_string())),
            ("currency".to_string(), Field::Str("CNY".to_string())),
            ("interval".to_string(), Field::Str("1d".to_string())),
            ("adjusted".to_string(), Field::Str("none".to_string())),
            ("date_ms".to_string(), Field::Long(EX_0522)),
            ("open_price".to_string(), Field::Double(10.0)),
            ("high_price".to_string(), Field::Double(10.5)),
            ("low_price".to_string(), Field::Double(9.8)),
            ("close_price".to_string(), Field::Double(10.2)),
            ("volume".to_string(), Field::Double(123_400.0)),
            ("turnover".to_string(), Field::Double(1_250_000.0)),
        ]);
        let (code, bar) = parse_daily_row(&row).expect("应能解析");
        assert_eq!(code, "600519");
        assert_eq!(bar.date, "2024-05-22");
        assert_eq!(bar.volume, 1234.0, "股 → 手（÷100）");
        assert_eq!(bar.turnover, 1_250_000.0, "成交额是真实金额，原样保留");

        let bad = Row::new(vec![
            ("thscode".to_string(), Field::Str("00700.HK".to_string())),
            ("date_ms".to_string(), Field::Long(EX_0522)),
        ]);
        assert!(parse_daily_row(&bad).is_none(), "港股/非 6 位代码跳过");
    }
}
