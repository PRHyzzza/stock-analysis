/**
 * 一目选股第二层质量筛选（纯函数，无 Vue 依赖）
 *
 * 目的：三役好転只说明「形态转多」，不说明「现在追进去的风险」。
 * 第二层用同一批日 K 再筛一遍可交易性、追高距离、云厚度、均线/MACD 共振与量能，
 * 全部条件都能从扫描已读取的 140 根日 K 计算，不增加网络请求。
 *
 * 口径（PROJECT.md §7.39）：
 *   - 数据：日 K ≥ 120 根；现价 ≥ 2 元；20 日均成交额 ≥ 1 亿元。
 *   - 不追高：现价距云上沿 ≤ 10%；价格在云下/云中不因这条被否（交给三役）。
 *   - 云质量：云厚 (云上沿-云下沿)/现价 ≥ 1.5%。
 *   - 趋势：MA5 > MA10 > MA20，MA20 较 5 根前上行，现价站上 MA20；
 *           MACD DIF > DEA 且 DIF > 0。
 *   - 量能：5 日均量 ≥ 20 日均量 × 1.1。
 *   - 相对强度：20 日涨幅跑赢上证指数；指数日 K 缺失时中性放行，不静默否决。
 *
 * 这些条件只描述「形态质量与追高风险」，不是买卖信号，也不代表收益预测；
 * 是否真的改善胜率必须用本地库回测（超额 + Wilson 下界 + 样本披露）验证。
 */
import { sma, macd } from "./indicators.js";

export const SCREENER_FILTER_RULES = {
  minBars: 120,
  minPrice: 2,
  minAvgAmount20: 1e8,
  maxCloudDistance: 0.10,
  minCloudThickness: 0.015,
  volumeRatio: 1.1,
  relativeLookback: 20,
};

export const SCREENER_FILTER_LABELS = {
  data: "数据",
  price: "价格",
  liquidity: "流动性",
  noChase: "不追高",
  cloudThickness: "云厚",
  ma: "均线",
  macd: "MACD",
  volume: "量能",
  relative: "相对强度",
};

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function avg(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  let sum = 0;
  for (const v of values) {
    if (v == null || !Number.isFinite(v)) return null;
    sum += v;
  }
  return sum / values.length;
}

/** 单根日 K 的成交额：库内 turnover 为 0 时由 volume × 每手股数 × close 回推 */
function amountOf(bar, multiplier = 100) {
  const turnover = num(bar?.turnover);
  if (turnover != null && turnover > 0) return turnover;
  const volume = num(bar?.volume);
  const close = num(bar?.close);
  if (volume == null || close == null || volume <= 0 || close <= 0) return null;
  return volume * multiplier * close;
}

function barDate(bar) {
  return String(bar?.date ?? "");
}

/**
 * 预先构建指数上下文，扫描时只建一次，避免每只股票都重建 Map。
 * @param {Array} indexBars
 * @returns {{ bars: Array, closes: Array<number|null>, byDate: Map<string, number> }}
 */
export function buildIndexContext(indexBars) {
  const bars = Array.isArray(indexBars) ? indexBars : [];
  const closes = bars.map((b) => num(b?.close));
  const byDate = new Map();
  for (let i = 0; i < bars.length; i++) {
    const d = barDate(bars[i]);
    if (d && closes[i] != null) byDate.set(d, i);
  }
  return { bars, closes, byDate };
}

function resolveIndexIndex(ctx, date) {
  if (!ctx || !Array.isArray(ctx.bars) || !ctx.bars.length) return -1;
  const exact = ctx.byDate?.get(date);
  if (exact != null) return exact;
  // 日期不齐（停牌/库内末根落后）：取日期 <= 股票截止日的最后一根
  for (let i = ctx.bars.length - 1; i >= 0; i--) {
    if (barDate(ctx.bars[i]) <= date) return i;
  }
  return -1;
}

function check(pass, reason, value = null, threshold = null) {
  return {
    pass,
    reason: pass ? "" : reason,
    value,
    threshold,
  };
}

/**
 * 对一只票的第二层质量筛选。
 * @param {Array} bars 日 K（按时间正序；扫描已读 140 根）
 * @param {object} res `ichimoku(bars)` 的返回值；只用 latest/cloud
 * @param {object} [context] `{ index: buildIndexContext(...) }` 或 `{ indexBars }`
 * @returns {{ pass:boolean, checks:object, reasons:string[] }}
 */
export function evaluateScreenerFilters(bars, res, context = {}) {
  const src = Array.isArray(bars) ? bars : [];
  const last = src.length - 1;
  const closes = src.map((b) => num(b?.close));
  const price = num(res?.latest?.price) ?? (last >= 0 ? closes[last] : null);
  const upper = num(res?.cloud?.upper);
  const lower = num(res?.cloud?.lower);
  const checks = {};

  checks.data = check(
    src.length >= SCREENER_FILTER_RULES.minBars,
    `日K ${src.length} 根（需 ≥${SCREENER_FILTER_RULES.minBars}）`,
    src.length,
    SCREENER_FILTER_RULES.minBars
  );

  checks.price = check(
    price != null && price >= SCREENER_FILTER_RULES.minPrice,
    `现价 ${price == null ? "--" : price.toFixed(2)} 元（需 ≥${SCREENER_FILTER_RULES.minPrice} 元）`,
    price,
    SCREENER_FILTER_RULES.minPrice
  );

  const recent20 = src.slice(-20);
  const multiplier =
    context.amountMultiplier === undefined ? 100 : context.amountMultiplier;
  if (multiplier === null) {
    // 港股成交量单位不统一（股/手随数据源），不拿错口径硬筛
    checks.liquidity = {
      pass: true,
      available: false,
      reason: "",
      value: null,
      threshold: SCREENER_FILTER_RULES.minAvgAmount20,
    };
  } else {
    const avgAmount =
      recent20.length === 20
        ? avg(recent20.map((b) => amountOf(b, multiplier)))
        : null;
    checks.liquidity = check(
      avgAmount != null && avgAmount >= SCREENER_FILTER_RULES.minAvgAmount20,
      `20 日均额 ${avgAmount == null ? "--" : (avgAmount / 1e8).toFixed(2) + " 亿"}（需 ≥1 亿）`,
      avgAmount,
      SCREENER_FILTER_RULES.minAvgAmount20
    );
  }

  const cloudDistance =
    price != null && upper != null && upper > 0 ? (price - upper) / upper : null;
  checks.noChase = check(
    cloudDistance != null && cloudDistance <= SCREENER_FILTER_RULES.maxCloudDistance,
    `距云上沿 ${cloudDistance == null ? "--" : (cloudDistance * 100).toFixed(1) + "%"}（需 ≤10%）`,
    cloudDistance,
    SCREENER_FILTER_RULES.maxCloudDistance
  );

  const cloudThickness =
    price != null && upper != null && lower != null && price > 0
      ? (upper - lower) / price
      : null;
  checks.cloudThickness = check(
    cloudThickness != null && cloudThickness >= SCREENER_FILTER_RULES.minCloudThickness,
    `云厚 ${cloudThickness == null ? "--" : (cloudThickness * 100).toFixed(2) + "%"}（需 ≥1.5%）`,
    cloudThickness,
    SCREENER_FILTER_RULES.minCloudThickness
  );

  const ma5 = sma(closes, 5);
  const ma10 = sma(closes, 10);
  const ma20 = sma(closes, 20);
  let maPass = false;
  let maReason = "均线数据不足";
  if (last >= 0) {
    const m5 = ma5[last];
    const m10 = ma10[last];
    const m20 = ma20[last];
    const prev20 = last >= 5 ? ma20[last - 5] : null;
    if (m5 != null && m10 != null && m20 != null && prev20 != null) {
      if (!(m5 > m10 && m10 > m20)) maReason = "MA5/10/20 未多头排列";
      else if (!(m20 > prev20)) maReason = "MA20 未上行";
      else if (!(closes[last] > m20)) maReason = "现价在 MA20 下";
      else maPass = true;
    }
  }
  checks.ma = check(maPass, maReason, ma20[last] ?? null, null);

  const m = macd(closes);
  const dif = m.dif[last] ?? null;
  const dea = m.dea[last] ?? null;
  checks.macd = check(
    last >= m.validFrom && dif != null && dea != null && dif > dea && dif > 0,
    "MACD 未处于 DIF>DEA 且 DIF>0",
    dif,
    dea
  );

  const vols = src.map((b) => num(b?.volume));
  const vol5 = last >= 4 ? avg(vols.slice(-5)) : null;
  const vol20 = recent20.length === 20 ? avg(vols.slice(-20)) : null;
  checks.volume = check(
    vol5 != null &&
      vol20 != null &&
      vol20 > 0 &&
      vol5 >= vol20 * SCREENER_FILTER_RULES.volumeRatio,
    `5 日均量 / 20 日均量 ${vol5 != null && vol20 ? (vol5 / vol20).toFixed(2) : "--"}（需 ≥1.1）`,
    vol5 != null && vol20 ? vol5 / vol20 : null,
    SCREENER_FILTER_RULES.volumeRatio
  );

  const idx =
    context.index || buildIndexContext(context.indexBars);
  const lastDate = last >= 0 ? barDate(src[last]) : "";
  const j = resolveIndexIndex(idx, lastDate);
  const lookback = SCREENER_FILTER_RULES.relativeLookback;
  const indexLabel = context.indexLabel || "上证指数";
  let relativePass = true;
  let relativeAvailable = false;
  let relativeValue = null;
  if (last >= lookback && j >= lookback) {
    const stockBase = closes[last - lookback];
    const indexBase = idx.closes[j - lookback];
    const stockLast = closes[last];
    const indexLast = idx.closes[j];
    if (stockBase > 0 && indexBase > 0 && stockLast != null && indexLast != null) {
      const stockRet = stockLast / stockBase - 1;
      const indexRet = indexLast / indexBase - 1;
      relativeValue = stockRet - indexRet;
      relativePass = relativeValue > 0;
      relativeAvailable = true;
    }
  }
  checks.relative = {
    pass: relativePass,
    available: relativeAvailable,
    reason: relativeAvailable
      ? `20 日超额（相对${indexLabel}）${(relativeValue * 100).toFixed(1)}%（需 >0）`
      : "",
    value: relativeValue,
    threshold: 0,
  };

  const reasons = Object.values(checks)
    .filter((c) => c.pass === false)
    .map((c) => c.reason);
  return { pass: reasons.length === 0, checks, reasons };
}