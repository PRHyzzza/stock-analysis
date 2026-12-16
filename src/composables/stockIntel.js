/**
 * 个股情报预加载（AI 上下文用，非响应式）
 *
 * 一次并行取四类同花顺官方数据（需 API Key，仅 A 股）：
 *   - valuation：估值快照（PE/PB/PS/PCF）
 *   - financial：财务指标（最近披露期）
 *   - sectors：所属行业/概念板块
 *   - anomaly：当日异动解读（这只票当天有异动才有内容）
 *
 * 任何一项失败只令该字段为 null，不影响其余项；全部失败返回 null。
 * 结果按代码缓存 5 分钟，避免每次发消息都打 4 个接口；并发中的同代码请求复用同一个 Promise。
 */
import { invoke } from "@tauri-apps/api/core";
import { getFuyaoKey } from "../utils/fuyao.js";
import { isHKCode } from "../utils/market.js";

const TTL_MS = 5 * 60 * 1000;
const cache = new Map(); // code -> { at, data }
const inflight = new Map(); // code -> Promise

function cleanCode(raw) {
  return String(raw ?? "")
    .trim()
    .replace(/^(sh|sz|bj)/i, "")
    .replace(/\.(sh|sz|bj)$/i, "");
}

async function fetchIntel(code, apiKey) {
  const [valRes, finRes, secRes, anoRes] = await Promise.allSettled([
    invoke("get_stock_valuations", { codes: [code], apiKey }),
    invoke("get_financial_indicators", { code, report: null, apiKey }),
    invoke("get_stock_sectors", { codes: [code], kind: null, apiKey }),
    invoke("get_anomaly_analysis", { codes: [code], apiKey }),
  ]);
  const pick = (res) => (res.status === "fulfilled" ? res.value : null);
  const valuation = Array.isArray(pick(valRes)) ? pick(valRes)[0] || null : null;
  const financial = pick(finRes);
  const sectorsRaw = pick(secRes);
  const sectors = Array.isArray(sectorsRaw) ? sectorsRaw[0] || null : null;
  const anomalyList = pick(anoRes);
  const anomaly = Array.isArray(anomalyList) ? anomalyList[0] || null : null;

  if (!valuation && !financial && !sectors && !anomaly) return null;
  return { valuation, financial, sectors, anomaly };
}

/**
 * 读取某只股票的情报（5 分钟缓存；无 Key / 港股 / 全失败返回 null）
 * @param {{code?: string, market?: string}|null} stock
 * @returns {Promise<{valuation:object|null, financial:object|null, sectors:object|null, anomaly:object|null}|null>}
 */
export async function loadStockIntel(stock) {
  if (!stock?.code) return null;
  const code = cleanCode(stock.code);
  if (!/^\d{6}$/.test(code) || isHKCode(code)) return null;
  const apiKey = getFuyaoKey();
  if (!apiKey) return null;

  const hit = cache.get(code);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.data;
  if (inflight.has(code)) return inflight.get(code);

  const p = fetchIntel(code, apiKey)
    .then((data) => {
      if (data) cache.set(code, { at: Date.now(), data });
      return data;
    })
    .catch(() => null)
    .finally(() => inflight.delete(code));
  inflight.set(code, p);
  return p;
}

/** 测试/调试用：清空缓存 */
export function clearStockIntelCache() {
  cache.clear();
  inflight.clear();
}
