/// 东方财富数据源
use crate::types::{MoneyFlow, MoneyFlowHistoryItem};
use std::collections::HashMap;

/// 从东方财富 JSONP 响应中解析 klines 数组
fn parse_fflow_jsonp(text: &str) -> Result<(String, serde_json::Value), String> {
    let json_str = text
        .strip_prefix("jQuery(")
        .and_then(|s| s.strip_suffix(");"))
        .ok_or_else(|| "JSONP 解析失败: 格式异常".to_string())?;

    let json: serde_json::Value = serde_json::from_str(json_str)
        .map_err(|e| format!("JSON 解析失败: {}", e))?;

    let rc = json.get("rc").and_then(|v| v.as_i64()).unwrap_or(-1);
    if rc != 0 {
        return Err(format!("东方财富 API 返回异常: rc={}", rc));
    }

    let klines = json
        .pointer("/data/klines")
        .and_then(|v| v.as_array())
        .and_then(|arr| arr.first())
        .and_then(|v| v.as_str())
        .ok_or_else(|| "未找到资金流向数据".to_string())?;

    Ok((klines.to_string(), json))
}

/// 获取个股主力资金流向（来自东方财富，作为腾讯 API 的备选）
/// 优先使用 push2delay 实时接口，回退到 push2his 历史接口
/// 注：push2 主域名被 WAF 拦截（连接被意外关闭），push2delay 可用
pub async fn fetch_money_flow(code: &str) -> Result<MoneyFlow, String> {
    let secid = crate::helpers::to_em_secid(code);

    let client = super::build_http_client()?;

    // 1) push2delay 实时接口
    let realtime_url = format!(
        "https://push2delay.eastmoney.com/api/qt/stock/fflow/kline/get?secid={}&fields1=f1,f2,f3,f7&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61,f62,f63,f64,f65&klt=101&lmt=1&ut=b2884a393a59ad64002292a3e90d46a5&cb=jQuery",
        secid
    );

    let resp = client
        .get(&realtime_url)
        .header("Referer", "https://data.eastmoney.com/")
        .header("Accept", "*/*")
        .send()
        .await
        .map_err(|e| format!("请求东方财富资金流向失败: {}", e))?;

    let text = resp.text().await.map_err(|e| format!("读取响应失败: {}", e))?;

    if !text.is_empty() {
        if let Ok((klines, _)) = parse_fflow_jsonp(&text) {
            let fields: Vec<&str> = klines.split(',').collect();
            if fields.len() >= 6 {
                let pf = |idx: usize| -> f64 {
                    fields.get(idx).unwrap_or(&"0").trim().parse::<f64>().unwrap_or(0.0)
                };
                // f52=主力, f53=小单, f54=中单, f55=大单, f56=超大单（单位：元 → 万元）
                let main_net_inflow = pf(1) / 10000.0;
                let small_net = pf(2) / 10000.0;
                let medium_net = pf(3) / 10000.0;
                let large_net = pf(4) / 10000.0;
                let super_large_net = pf(5) / 10000.0;

                // 实时接口不含占比字段，用今日成交额计算各档占比
                // fetch_stock_quote 已统一成交额单位为万元（含港股归一化）
                let nets_wan = [main_net_inflow, super_large_net, large_net, medium_net, small_net];
                let pcts = if let Ok(quote) = super::tencent::fetch_stock_quote(code).await {
                    let turnover_wan = quote.turnover;
                    if turnover_wan > 0.0 {
                        nets_wan.map(|n| (n / turnover_wan) * 100.0)
                    } else {
                        [0.0; 5]
                    }
                } else {
                    [0.0; 5]
                };
                return Ok(MoneyFlow {
                    main_net_inflow,
                    main_net_pct: pcts[0],
                    super_large_net,
                    super_large_pct: pcts[1],
                    large_net,
                    large_pct: pcts[2],
                    medium_net,
                    medium_pct: pcts[3],
                    small_net,
                    small_pct: pcts[4],
                });
            }
        }
    }

    // 2) 回退到 push2his 历史接口
    let hist_url = format!(
        "https://push2his.eastmoney.com/api/qt/stock/fflow/daykline/get?secid={}&fields1=f1,f2,f3,f7&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61,f62,f63,f64,f65&klt=101&lmt=1&ut=b2884a393a59ad64002292a3e90d46a5&cb=jQuery",
        secid
    );

    let resp = client
        .get(&hist_url)
        .header("Referer", "https://data.eastmoney.com/")
        .header("Accept", "*/*")
        .send()
        .await
        .map_err(|e| format!("请求东方财富历史资金流向失败: {}", e))?;

    let text = resp.text().await.map_err(|e| format!("读取响应失败: {}", e))?;
    let (klines, _) = parse_fflow_jsonp(&text)?;

    let fields: Vec<&str> = klines.split(',').collect();
    if fields.len() < 11 {
        return Err(format!("东方财富数据字段不足: {}", fields.len()));
    }

    let pf = |idx: usize| -> f64 {
        fields.get(idx).unwrap_or(&"0").trim().parse::<f64>().unwrap_or(0.0)
    };

    Ok(MoneyFlow {
        main_net_inflow: pf(1) / 10000.0,
        main_net_pct: pf(6),
        super_large_net: pf(5) / 10000.0,
        super_large_pct: pf(10),
        large_net: pf(4) / 10000.0,
        large_pct: pf(9),
        medium_net: pf(3) / 10000.0,
        medium_pct: pf(8),
        small_net: pf(2) / 10000.0,
        small_pct: pf(7),
    })
}

/// 获取个股资金流向历史（近 N 个交易日的主力/各档净流入，单位：万元）
/// 数据源：push2his daykline 接口（lmt=limit，klines **按日期升序**返回，直接映射即可，
/// 勿反转——前端 lightweight-charts 要求时间升序，实测反转会导致 "data must be asc ordered" 断言失败）
/// 字段映射：f51 日期, f52 主力, f53 小单, f54 中单, f55 大单, f56 超大单（元 → 万元）, f62 收盘价
pub async fn fetch_money_flow_history(
    code: &str,
    limit: u32,
) -> Result<Vec<MoneyFlowHistoryItem>, String> {
    let secid = crate::helpers::to_em_secid(code);
    let client = super::build_http_client()?;

    let url = format!(
        "https://push2his.eastmoney.com/api/qt/stock/fflow/daykline/get?secid={}&fields1=f1,f2,f3,f7&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61,f62,f63,f64,f65&klt=101&lmt={}&ut=b2884a393a59ad64002292a3e90d46a5&cb=jQuery",
        secid, limit
    );

    let resp = client
        .get(&url)
        .header("Referer", "https://data.eastmoney.com/")
        .header("Accept", "*/*")
        .send()
        .await
        .map_err(|e| format!("请求东方财富资金流向历史失败: {}", e))?;

    let text = resp.text().await.map_err(|e| format!("读取响应失败: {}", e))?;

    // 解析 JSONP（需要整个 klines 数组，而非第一条）
    let json_str = text
        .strip_prefix("jQuery(")
        .and_then(|s| s.strip_suffix(");"))
        .ok_or_else(|| "JSONP 解析失败: 格式异常".to_string())?;
    let json: serde_json::Value = serde_json::from_str(json_str)
        .map_err(|e| format!("JSON 解析失败: {}", e))?;
    let rc = json.get("rc").and_then(|v| v.as_i64()).unwrap_or(-1);
    if rc != 0 {
        return Err(format!("东方财富 API 返回异常: rc={}", rc));
    }
    let klines = json
        .pointer("/data/klines")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "未找到资金流向历史数据".to_string())?;

    let mut items = Vec::with_capacity(klines.len());
    for line in klines {
        let line = line.as_str().unwrap_or("");
        let fields: Vec<&str> = line.split(',').collect();
        if fields.len() < 12 {
            continue;
        }
        let pf = |idx: usize| -> f64 {
            fields.get(idx).unwrap_or(&"0").trim().parse::<f64>().unwrap_or(0.0)
        };
        items.push(MoneyFlowHistoryItem {
            date: fields[0].to_string(),
            main_net_inflow: pf(1) / 10000.0,
            small_net: pf(2) / 10000.0,
            medium_net: pf(3) / 10000.0,
            large_net: pf(4) / 10000.0,
            super_large_net: pf(5) / 10000.0,
            close: pf(11),
        });
    }
    Ok(items)
}

// ── 板块资金流（行业/概念，按名称匹配到同花顺板块） ──

/// 板块主力净流入（元）
#[derive(Debug, Clone)]
pub struct SectorFundFlow {
    pub name: String,
    pub main_net_inflow: f64,
}

/// 板块名称归一化：去掉空白、统一全角括号（跨数据源按名称匹配用）
pub fn sector_name_key(name: &str) -> String {
    name.chars()
        .filter(|c| !c.is_whitespace())
        .map(|c| match c {
            '（' => '(',
            '）' => ')',
            other => other,
        })
        .collect()
}

fn em_num(v: &serde_json::Value) -> Option<f64> {
    match v {
        serde_json::Value::Number(n) => n.as_f64(),
        serde_json::Value::String(s) => s.trim().parse::<f64>().ok(),
        _ => None,
    }
}

/// 解析东财 clist 板块列表一页：返回 (条目, total)
fn parse_sector_fund_page(body: &serde_json::Value) -> (Vec<SectorFundFlow>, u64) {
    let total = body
        .pointer("/data/total")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let items = body
        .pointer("/data/diff")
        .and_then(|d| d.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|it| {
                    let name = it["f14"].as_str()?.trim();
                    if name.is_empty() {
                        return None;
                    }
                    let inflow = em_num(&it["f62"])?;
                    Some(SectorFundFlow {
                        name: name.to_string(),
                        main_net_inflow: inflow,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    (items, total)
}

/// 获取东财行业/概念板块主力净流入（按归一化名称索引）
/// 同花顺官方指数资金流不对外，仅作为板块页补充字段；失败由调用方降级为 None。
pub async fn fetch_sector_fund_flow(
    kind: &str,
) -> Result<HashMap<String, SectorFundFlow>, String> {
    let fs = match kind {
        "industry" => "m:90+t:2+f:!50",
        "cn_concept" => "m:90+t:3+f:!50",
        _ => return Ok(HashMap::new()),
    };
    let client = super::build_http_client()?;
    let mut map = HashMap::new();
    let mut page = 1u32;
    loop {
        let url = format!(
            "https://push2delay.eastmoney.com/api/qt/clist/get?pn={}&pz=100&po=1&np=1&ut=bd1d9ddb04089700cf9c27f6f7426281&fltt=2&invt=2&fid=f62&fs={}&fields=f12,f14,f62",
            page, fs
        );
        let resp = client
            .get(&url)
            .header("Referer", "https://data.eastmoney.com/bkzj/hy.html")
            .header("Accept", "*/*")
            .send()
            .await
            .map_err(|e| format!("请求东方财富板块资金失败: {}", e))?;
        let body = super::read_json(resp, "东方财富板块资金").await?;
        let (items, total) = parse_sector_fund_page(&body);
        if items.is_empty() {
            break;
        }
        for it in items {
            map.entry(sector_name_key(&it.name)).or_insert(it);
        }
        let fetched = (page as u64) * 100;
        if total == 0 || fetched >= total || page >= 20 {
            break;
        }
        page += 1;
    }
    Ok(map)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn 解析板块资金页与名称归一() {
        let body = json!({"data": {"total": 495, "diff": [
            {"f12": "BK0475", "f14": "银行", "f62": 123456789.0},
            {"f12": "BK0476", "f14": "证券", "f62": "-"},
            {"f12": "BK0477", "f14": " 白酒 ", "f62": "-9876543.5"}
        ]}});
        let (items, total) = parse_sector_fund_page(&body);
        assert_eq!(total, 495);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].name, "银行");
        assert_eq!(items[0].main_net_inflow, 123456789.0);
        assert_eq!(items[1].name, "白酒");
        assert!((items[1].main_net_inflow + 9876543.5).abs() < 1e-6);
        assert_eq!(sector_name_key(" 银行（A股） "), "银行(A股)");
    }
}
