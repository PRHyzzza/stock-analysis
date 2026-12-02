/// 美元指数数据源（FRED，免费、无需 Key）
///
/// 只做「美元强弱」历史日线，供「美元 vs 恒生」对比图使用。
/// 用 FRED 的 `DTWEXBGS`（Trade Weighted U.S. Dollar Index: Broad, Goods and Services，
/// 美联储广义贸易加权美元指数）——它不是 ICE 的 DXY 本体，但两者走势高度一致；
/// 本项目对比图一律**重基 100**看相对涨跌，指数绝对值无所谓，故用它作为美元强弱口径。
///
/// 为什么不用 USD/CNY：人民币兑美元是有管理的、区间窄，走势本身信息量低，
/// 「美元 vs 恒生」看的是美元流动性/强弱周期，广义美元指数才反映得到。
/// 为什么不用 DXY 官方源：免费历史日线源实测都不稳（Sina 只有 2019 旧合约、
/// 东财被墙、Yahoo/Stooq 有反爬），FRED CSV 是唯一稳定可用的。
use crate::types::DateClose;

/// FRED 前面有一层 WAF：**只放行 curl/wget 这类客户端 UA**。
/// 实测浏览器 UA（`Mozilla/5.0 (Windows...)` / 完整 Chrome UA）、自定义 UA、空 UA
/// 都会被挂起直到 15s 超时（正是应用默认 UA 命中此坑，导致「请求美元指数历史失败:
/// error sending request」）。所以这个请求单独把 UA 覆盖成 curl 形式。
const FRED_UA: &str = "curl/8.7.1";

/// 拉取美元指数历史日线，按日期升序返回。区间端点 `YYYY-MM-DD`。
///
/// FRED CSV 形如：
/// ```text
/// observation_date,DTWEXBGS
/// 2026-11-25,124.1034
/// 2026-11-26,          ← 节假日可能为空
/// 2026-11-27,123.9881
/// ```
/// 空值/`.` 直接跳过，不写 0（避免把「没数据」伪装成「指数为 0」）。
pub async fn fetch_usd_index_history(from: &str, to: &str) -> Result<Vec<DateClose>, String> {
    // FRED 偶发连接抖动，重试 3 次（每次成功 ~1s；超时/断连才重试，命中后立即返回）
    let mut last_err = String::new();
    for attempt in 0..3 {
        match fetch_usd_index_once(from, to).await {
            Ok(v) => return Ok(v),
            Err(e) => {
                last_err = e;
                if attempt < 2 {
                    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
                }
            }
        }
    }
    Err(last_err)
}

async fn fetch_usd_index_once(from: &str, to: &str) -> Result<Vec<DateClose>, String> {
    let client = super::build_http_client()?;
    let url = format!(
        "https://fred.stlouisfed.org/graph/fredgraph.csv?id=DTWEXBGS&cosd={}&coed={}",
        from, to
    );

    let resp = client
        .get(&url)
        .header("User-Agent", FRED_UA) // 覆盖默认浏览器 UA，否则 FRED WAF 挂起直到超时
        .header("Accept", "text/csv")
        .send()
        .await
        .map_err(|e| format!("请求美元指数历史失败: {}", e))?;

    let status = resp.status();
    let text = resp
        .text()
        .await
        .map_err(|e| format!("读取美元指数历史失败: {}", e))?;
    if !status.is_success() {
        let snippet: String = text.chars().take(120).collect();
        return Err(format!("美元指数历史 HTTP {}: {}", status, snippet.trim()));
    }

    let mut out = parse_fred_csv(&text);
    if out.is_empty() {
        let snippet: String = text.chars().take(120).collect();
        return Err(format!("美元指数历史为空（区间内无数据）: {}", snippet.trim()));
    }
    out.sort_by(|a, b| a.date.cmp(&b.date));
    Ok(out)
}

/// 解析 FRED CSV（`observation_date,DTWEXBGS`）为 `DateClose` 升序前的原始顺序。
/// 跳过表头、空行、空值/`.`；只保留合法的 `YYYY-MM-DD` 与正数。纯函数，便于单测。
fn parse_fred_csv(text: &str) -> Vec<DateClose> {
    let mut out = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with("observation_date") {
            continue;
        }
        let Some((date, val)) = line.split_once(',') else { continue };
        let date = date.trim();
        let val = val.trim();
        if date.len() != 10 || val.is_empty() || val == "." {
            continue;
        }
        if let Ok(close) = val.parse::<f64>() {
            if close > 0.0 {
                out.push(DateClose { date: date.to_string(), close });
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_fred_csv_skips_header_and_blanks() {
        let csv = "observation_date,DTWEXBGS\n2026-11-25,124.1034\n2026-11-26,\n2026-11-27,.\n2026-11-28,123.9881\nbadline\n";
        let out = parse_fred_csv(csv);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].date, "2026-11-25");
        assert_eq!(out[0].close, 124.1034);
        assert_eq!(out[1].date, "2026-11-28");
        assert_eq!(out[1].close, 123.9881);
    }
}
