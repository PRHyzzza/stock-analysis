/**
 * hotSelect — 「选股分」（移植 iblog paper 模块 PaperSelectionService 的打分口径）
 *
 * **定位：纯参考评分，不下单、不产候选池。** 与 `paperScore.js`（6 因子 0-100 参考分）
 * 构成模拟盘自选的**两套并列评分**：
 * - `paperScore`：回答「这只票现在强不强、有没有风险」，对任意标的都能算，用于排序与复盘
 * - `hotSelect`：回答「技术形态 + 资金流入 + 人气（热榜名次）的配合度」，权重合计 140
 *   （不是百分制），由 `usePaperAccount.loadPoolScores` 在自选页逐只计算并展示
 * 两者都是**排序/观察工具，不是收益预测**（§7.19/§7.26/§7.35），UI 必须如实标注。
 *
 * 口径来源：iblog `PaperSelectionService`（Java）——
 *   候选池 = 同花顺热榜前 `universeSize` 只（不做全市场扫描，5000+ 只拉日 K 会被上游限流）
 *   打分 = 均线 25 / 站上 MA20 10（二者互斥）、MACD 20、量比 15、主力净流入 20、
 *          主力净占比 5、RSI 10、当日涨幅 5、热榜名次上升 5、换手率 5、流通市值 5、
 *          近 20 日涨停 10、分时站上均价 10；入选用 `score >= minScore(60) && reasons.length > 0`
 *   硬过滤 = 一票否决层（默认全关，`strictFilters` 打开）
 *
 * **口径差异（必须在 UI 披露，不得静默补齐）**：
 * iblog 还有几个本项目没有数据源的加分项 —— 新闻情绪（±15/-10）、热榜名次权重 hotness、
 * 昨日首板、缩量上涨、两年新高、竞价/早盘换手率、股东户数、盈利要求。
 * 这些因子本模块**不计分**（不补 0 分假值来拉低分数，而是记入 `missing`），
 * 因此同样一只票在本模块的分数天然低于 iblog 同参数下的分数，门槛需按实际分布调。
 * 缺失因子只影响「少拿分」，不会把票错误抬高分。
 */

import { macd, sma } from "./indicators.js";
import { clamp, round1 } from "./scoreMath.js";
import { getLimitThreshold } from "./limit.js";

/** 因子元数据（顺序即 UI 展示顺序）；maTrend 与 ma20 互斥，权重合计 140 */
export const HOT_SELECT_FACTORS = Object.freeze([
  { id: "maTrend", name: "均线多头", weight: 25, hint: "收盘 > MA5 > MA10 > MA20" },
  { id: "ma20", name: "站上 20 日线", weight: 10, hint: "多头排列不成立时，收盘仍在 MA20 上方" },
  { id: "macd", name: "MACD 红柱", weight: 20, hint: "DIF 在 DEA 上方且柱线为正" },
  { id: "volumeRatio", name: "量比", weight: 15, hint: "量比 ≥ 1.2" },
  { id: "moneyFlow", name: "主力净流入", weight: 20, hint: "当日主力净流入为正" },
  { id: "moneyFlowPct", name: "主力净占比", weight: 5, hint: "主力净流入占成交额 ≥ 5%" },
  { id: "rsi", name: "RSI 健康区", weight: 10, hint: "RSI14 落在 40–70" },
  { id: "change", name: "温和上涨", weight: 5, hint: "当日涨幅在 (0, 上限] 之间（默认上限 7%）" },
  { id: "hotRankUp", name: "热榜名次上升", weight: 5, hint: "热榜名次较上一次榜单上升" },
  { id: "turnover", name: "换手率", weight: 5, hint: "换手率 3%–15%" },
  { id: "floatCap", name: "流通市值", weight: 5, hint: "流通市值 50–200 亿" },
  { id: "limitUp", name: "涨停记忆", weight: 10, hint: "近 20 个交易日内出现过涨停" },
  { id: "vwap", name: "分时强势", weight: 10, hint: "≥95% 的分时点站上均价线" },
]);

/** 默认参数（与 iblog PaperStrategyParams 同名项保持一致，未列出的为未知项） */
export const DEFAULT_HOT_SELECT_CONFIG = Object.freeze({
  /** 候选池大小：只看热榜前 N 只 */
  universeSize: 20,
  /** 最多返回几只候选 */
  maxCandidates: 5,
  /** 入选最低分 */
  minScore: 60,
  /** 量比门槛 */
  volumeRatioMin: 1.2,
  /** 主力净占比门槛（%） */
  moneyFlowPctMin: 5,
  /** RSI 健康区 */
  rsiLow: 40,
  rsiHigh: 70,
  /** 当日涨幅上限（iblog 按市场情绪动态放宽，本项目用固定值并在 UI 说明） */
  changeMaxPct: 7,
  /** 换手率区间（%） */
  turnoverMin: 3,
  turnoverMax: 15,
  /** 流通市值区间（亿元） */
  floatCapMin: 50,
  floatCapMax: 200,
  /** 分时站上均价线的最低占比 */
  vwapAboveRatio: 0.95,
  /** 涨停记忆回看天数 */
  limitUpLookback: 20,
  /** 只要热榜名次上升的票（iblog requireHotRankUp） */
  requireHotRankUp: false,
  /** 硬过滤开关（iblog strictFilters，默认全关） */
  strictFilters: false,
  /** 日 K 少于该根数无法算指标，直接跳过 */
  minBars: 30,
  /** 题材加成上限（来自 marketSentiment.sectorBoostOf，0–8） */
  sectorBoostMax: 8,
});

/** 数字取值：空值/非法返回 null（`Number(null)` 是 0，不能直接转） */
function pickNum(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** 参数规整（UI 输入与 localStorage 历史值都要过一遍） */
export function normalizeHotSelectConfig(raw = {}) {
  const src = raw && typeof raw === "object" ? raw : {};
  const d = DEFAULT_HOT_SELECT_CONFIG;
  const num = (v, lo, hi, fallback) => {
    const n = pickNum(v);
    return n === null ? fallback : clamp(n, lo, hi);
  };
  return {
    universeSize: Math.round(num(src.universeSize, 1, 100, d.universeSize)),
    maxCandidates: Math.round(num(src.maxCandidates, 1, 20, d.maxCandidates)),
    minScore: Math.round(num(src.minScore, 0, 200, d.minScore)),
    volumeRatioMin: num(src.volumeRatioMin, 0, 10, d.volumeRatioMin),
    moneyFlowPctMin: num(src.moneyFlowPctMin, 0, 100, d.moneyFlowPctMin),
    rsiLow: Math.round(num(src.rsiLow, 0, 100, d.rsiLow)),
    rsiHigh: Math.round(num(src.rsiHigh, 0, 100, d.rsiHigh)),
    changeMaxPct: num(src.changeMaxPct, 0, 30, d.changeMaxPct),
    turnoverMin: num(src.turnoverMin, 0, 100, d.turnoverMin),
    turnoverMax: num(src.turnoverMax, 0, 100, d.turnoverMax),
    floatCapMin: num(src.floatCapMin, 0, 100000, d.floatCapMin),
    floatCapMax: num(src.floatCapMax, 0, 100000, d.floatCapMax),
    vwapAboveRatio: num(src.vwapAboveRatio, 0, 1, d.vwapAboveRatio),
    limitUpLookback: Math.round(num(src.limitUpLookback, 5, 250, d.limitUpLookback)),
    requireHotRankUp: src.requireHotRankUp === true,
    strictFilters: src.strictFilters === true,
    minBars: Math.round(num(src.minBars, 26, 250, d.minBars)),
    sectorBoostMax: num(src.sectorBoostMax, 0, 20, d.sectorBoostMax),
  };
}

/** RSI（Wilder 平滑），与 paperScore 同口径；不足 period+1 根返回 null */
function rsiLast(closes, period = 14) {
  if (!closes || closes.length <= period) return null;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gain += d;
    else loss -= d;
  }
  let avgGain = gain / period;
  let avgLoss = loss / period;
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    avgGain = (avgGain * (period - 1) + Math.max(d, 0)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(-d, 0)) / period;
  }
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

/** 规整 K 线：只留有效行并按日期升序（调用方可能传入倒序或不含 date 的合成数据） */
export function normalizeBars(bars) {
  const src = Array.isArray(bars) ? bars : [];
  const out = [];
  for (const b of src) {
    if (!b || typeof b !== "object") continue;
    const close = pickNum(b.close);
    if (close === null || close <= 0) continue;
    out.push({
      date: typeof b.date === "string" ? b.date : "",
      open: pickNum(b.open) ?? close,
      high: pickNum(b.high) ?? close,
      low: pickNum(b.low) ?? close,
      close,
      volume: pickNum(b.volume) ?? 0,
    });
  }
  out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return out;
}

/** 近 N 日是否出现过涨停（按收盘涨幅与板块阈值比较）；港股返回 null（不适用） */
function hasLimitUp(bars, code, lookback) {
  if (bars.length < 2) return null;
  const threshold = getLimitThreshold(code);
  if (!threshold) return null;
  const from = Math.max(1, bars.length - lookback);
  for (let i = from; i < bars.length; i++) {
    const prev = bars[i - 1].close;
    if (prev <= 0) continue;
    if (((bars[i].close - prev) / prev) * 100 >= threshold) return true;
  }
  return false;
}

/**
 * 单票打分
 * @param {object} input
 * @param {string} input.code
 * @param {string} [input.name]
 * @param {object} [input.hot]   热榜条目（HotStockItem：snake_case，order/hot_rank_chg）
 * @param {object} [input.quote] 腾讯行情（StockQuote：camelCase，含 floatCap/volumeRatio）
 * @param {Array}  [input.bars]  日 K（截至当前，调用方负责剔除当日未完成 bar）
 * @param {object} [input.money] 资金流（{ mainNetInflow(万元), mainNetPct(%) }）
 * @param {object} [input.intraday] 分时（{ items: [{ price, vwap }] }）
 * @param {object} [input.context] { sectorBoost 0–8, sentimentFactor 0.90–1.10 }
 * @param {object} [input.config]
 * @returns {{ code,name,enough,score,baseScore,parts,reasons,missing,notes,metrics,rejected }}
 */
export function scoreHotCandidate(input = {}) {
  const cfg = normalizeHotSelectConfig(input.config);
  const code = String(input.code || "");
  const name = String(input.name || input.quote?.name || "");
  const hot = input.hot && typeof input.hot === "object" ? input.hot : null;
  const quote = input.quote && typeof input.quote === "object" ? input.quote : null;
  const money = input.money && typeof input.money === "object" ? input.money : null;
  const intraday = input.intraday && typeof input.intraday === "object" ? input.intraday : null;
  const ctx = input.context && typeof input.context === "object" ? input.context : null;

  const parts = [];
  const reasons = [];
  const missing = [];
  const notes = [];
  const metrics = {};
  const add = (id, score, reason) => {
    if (score > 0) {
      parts.push({ id, name: HOT_SELECT_FACTORS.find((f) => f.id === id)?.name || id, score });
      if (reason) reasons.push(reason);
    }
    return score;
  };

  const bars = normalizeBars(input.bars);
  metrics.bars = bars.length;

  if (bars.length < cfg.minBars) {
    return {
      code, name, enough: false, score: 0, baseScore: 0, parts: [],
      reasons: [], missing: [`日K不足 ${cfg.minBars} 根`], notes: [], metrics, rejected: null,
    };
  }

  const closes = bars.map((b) => b.close);
  const last = bars[bars.length - 1].close;
  metrics.close = last;

  // ① 均线（互斥：多头排列 25，否则站上 MA20 10）
  const ma5 = sma(closes, 5);
  const ma10 = sma(closes, 10);
  const ma20 = sma(closes, 20);
  const ma5v = pickNum(ma5[ma5.length - 1]);
  const ma10v = pickNum(ma10[ma10.length - 1]);
  const ma20v = pickNum(ma20[ma20.length - 1]);
  metrics.ma5 = ma5v;
  metrics.ma10 = ma10v;
  metrics.ma20 = ma20v;
  if (ma5v !== null && ma10v !== null && ma20v !== null) {
    if (last > ma5v && ma5v > ma10v && ma10v > ma20v) {
      add("maTrend", 25, "均线多头排列");
    } else if (last >= ma20v) {
      add("ma20", 10, "站上 20 日线");
    }
  }

  // ② MACD：DIF 在 DEA 上方且红柱为正
  const m = macd(closes);
  const i = closes.length - 1;
  if (i >= m.validFrom) {
    metrics.dif = round1(m.dif[i]);
    metrics.dea = round1(m.dea[i]);
    metrics.hist = round1(m.hist[i]);
    if (m.dif[i] > m.dea[i] && m.hist[i] > 0) add("macd", 20, "MACD 红柱");
  }

  // ③ 量比（实时行情字段；缺失记 missing，不用日 K 估算——盘中会用半天量冒充全天量）
  const volumeRatio = quote ? pickNum(quote.volumeRatio) : null;
  if (volumeRatio === null || volumeRatio <= 0) {
    missing.push("量比");
  } else {
    metrics.volumeRatio = volumeRatio;
    if (volumeRatio >= cfg.volumeRatioMin) add("volumeRatio", 15, `量比 ${round1(volumeRatio)}`);
  }

  // ④ 资金流（东财单只接口，可能被上游限流）
  if (money) {
    const inflow = pickNum(money.mainNetInflow);
    const pct = pickNum(money.mainNetPct);
    if (inflow !== null && pct !== null) {
      metrics.mainNetInflow = inflow;
      metrics.mainNetPct = pct;
      if (inflow > 0) {
        add("moneyFlow", 20, inflow >= 10000
          ? `主力净流入 ${round1(inflow / 10000)} 亿`
          : `主力净流入 ${Math.round(inflow)} 万`);
        if (pct >= cfg.moneyFlowPctMin) add("moneyFlowPct", 5, `主力净占比 ${round1(pct)}%`);
      }
    } else {
      missing.push("资金流");
    }
  } else {
    missing.push("资金流");
  }

  // ⑤ RSI 健康区
  const rsi = rsiLast(closes, 14);
  if (rsi === null) {
    missing.push("RSI");
  } else {
    metrics.rsi = round1(rsi);
    if (rsi >= cfg.rsiLow && rsi <= cfg.rsiHigh) add("rsi", 10, `RSI ${Math.round(rsi)}`);
  }

  // ⑥ 当日涨幅（温和上涨）
  const changePct = quote ? pickNum(quote.changePct) : null;
  if (changePct === null) {
    missing.push("当日涨幅");
  } else {
    metrics.changePct = changePct;
    if (changePct > 0 && changePct <= cfg.changeMaxPct) {
      add("change", 5, `当日涨幅 ${round1(changePct)}%`);
    }
  }

  // ⑦ 热榜名次上升
  const rankChg = hot ? pickNum(hot.hot_rank_chg ?? hot.hotRankChg) : null;
  if (rankChg === null) {
    missing.push("热榜名次变化");
  } else {
    metrics.hotRankChg = rankChg;
    if (rankChg > 0) add("hotRankUp", 5, `热榜名次上升 ${rankChg}`);
  }

  // ⑧ 换手率
  const turnover = quote ? pickNum(quote.turnoverRate) : null;
  if (turnover === null) {
    missing.push("换手率");
  } else {
    metrics.turnoverRate = turnover;
    if (turnover >= cfg.turnoverMin && turnover <= cfg.turnoverMax) {
      add("turnover", 5, `换手率 ${round1(turnover)}%`);
    }
  }

  // ⑨ 流通市值
  const floatCap = quote ? pickNum(quote.floatCap) : null;
  if (floatCap === null || floatCap <= 0) {
    missing.push("流通市值");
  } else {
    metrics.floatCap = floatCap;
    if (floatCap >= cfg.floatCapMin && floatCap <= cfg.floatCapMax) {
      add("floatCap", 5, `流通市值 ${Math.round(floatCap)} 亿`);
    }
  }

  // ⑩ 涨停记忆
  const limitUp = hasLimitUp(bars, code, cfg.limitUpLookback);
  if (limitUp === null) {
    if (getLimitThreshold(code) === 0) notes.push("港股无涨跌停，涨停记忆不计分");
    else missing.push("涨停记忆");
  } else {
    metrics.limitUp = limitUp;
    if (limitUp) add("limitUp", 10, `近 ${cfg.limitUpLookback} 日有涨停`);
  }

  // ⑪ 分时站上均价线（只对接近门槛的票拉分时，由调用方控制请求预算）
  const items = Array.isArray(intraday?.items) ? intraday.items : [];
  const valid = items.filter((it) => it && pickNum(it.vwap) > 0 && pickNum(it.price) > 0);
  if (valid.length < 10) {
    missing.push("分时均价");
  } else {
    const above = valid.filter((it) => Number(it.price) >= Number(it.vwap)).length;
    const ratio = above / valid.length;
    metrics.vwapAboveRatio = ratio;
    metrics.vwapPoints = valid.length;
    if (ratio >= cfg.vwapAboveRatio) {
      add("vwap", 10, `分时 ${Math.round(ratio * 100)}% 站上均价`);
    }
  }

  // ⑫ 环境加成：先加题材（0–8），再乘情绪系数（0.90–1.10），与 paperScore 顺序一致
  let baseScore = 0;
  for (const p of parts) baseScore += p.score;

  let sectorBoost = 0;
  let sentimentFactor = 1;
  if (ctx) {
    const sb = pickNum(ctx.sectorBoost);
    if (sb !== null) sectorBoost = clamp(sb, 0, cfg.sectorBoostMax);
    const sf = pickNum(ctx.sentimentFactor);
    if (sf !== null) sentimentFactor = clamp(sf, 0.9, 1.1);
  }
  metrics.sectorBoost = sectorBoost;
  metrics.sentimentFactor = sentimentFactor;

  const score = round1(clamp((baseScore + sectorBoost) * sentimentFactor, 0, 200));

  // ⑬ 硬过滤（一票否决，默认关闭）：只对已有数据生效，缺数据不否决而是记 missing
  const rejected = cfg.strictFilters
    ? strictReject({ code, quote, metrics, cfg })
    : null;

  if (reasons.length === 0) missing.push("无任何命中因子");

  return {
    code, name, enough: true, score, baseScore: round1(baseScore), parts, reasons,
    missing, notes, metrics, rejected,
  };
}

/**
 * 硬过滤（对应 iblog `strictReject`，按本项目可得数据裁剪）
 * 返回首个失败的中文原因，通过返回 null。顺序即否决优先级。
 *
 * 注意与打分的内在张力：`limitUp` 因子奖励「近 20 日有涨停」（有资金记忆），
 * 硬过滤却把「近期已涨停」当追高理由否决——iblog 同样如此（`noLimitUpWithinDays`
 * 默认 0 关闭），所以只在用户显式打开严格过滤时生效。
 */
export function strictReject({ code, quote, metrics, cfg } = {}) {
  const q = quote || {};
  const price = pickNum(q.price);
  const open = pickNum(q.open);
  const ma5 = metrics?.ma5;
  const ma20 = metrics?.ma20;

  if (price === null || price <= 0) return "无实时报价";
  if (open !== null && open > 0 && price <= open) return "现价未高于今开";
  const vr = metrics?.volumeRatio;
  if (vr !== null && vr !== undefined && vr < cfg.volumeRatioMin) {
    return `量比 ${round1(vr)} < ${cfg.volumeRatioMin}`;
  }
  if (ma5 !== null && ma5 !== undefined && ma20 !== null && ma20 !== undefined && ma20 > 0) {
    if (ma5 / ma20 < 1) return "MA5 低于 MA20";
  }
  const cap = metrics?.floatCap;
  if (cap !== null && cap !== undefined && cap < cfg.floatCapMin) {
    return `流通市值 ${Math.round(cap)} 亿 < ${cfg.floatCapMin} 亿`;
  }
  if (metrics?.limitUp === true) return `近 ${cfg.limitUpLookback} 日已有涨停（追高）`;
  if (!getLimitThreshold(code)) return null;
  return null;
}

/**
 * 批量选股：热榜池 → 打分 → 门槛/硬过滤 → 排序截断
 * @param {object} input
 * @param {Array}  input.hotList 热榜（按榜单顺序）
 * @param {object|Array} [input.quotes] 行情 map 或数组
 * @param {object} [input.barsByCode]
 * @param {object} [input.moneyByCode]
 * @param {object} [input.intradayByCode]
 * @param {object} [input.context] { sectorBoostByCode: {...}, sentimentFactor }
 * @param {object} [input.config]
 * @returns {{ scanned:number, universe:number, candidates:Array, skipped:Array }}
 */
export function selectCandidates(input = {}) {
  const cfg = normalizeHotSelectConfig(input.config);
  const hotList = Array.isArray(input.hotList) ? input.hotList : [];
  const quotes = input.quotes;
  const quoteOf = (code) => {
    if (!quotes) return null;
    if (Array.isArray(quotes)) return quotes.find((q) => q && q.code === code) || null;
    return quotes[code] || null;
  };
  const ctx = input.context && typeof input.context === "object" ? input.context : {};
  const sectorBoostOf = (code) => pickNum(ctx.sectorBoostByCode?.[code]) ?? 0;

  const candidates = [];
  const skipped = [];
  let scanned = 0;

  for (const hot of hotList) {
    if (scanned >= cfg.universeSize) break;
    const code = String(hot?.code || "").trim();
    if (!/^\d{6}$/.test(code)) {
      skipped.push({ code, name: hot?.name || "", reason: "非沪深北 6 位代码" });
      continue;
    }
    scanned++;
    const name = String(hot?.name || "");
    // iblog：ST 一律剔除（名称口径，含 *ST / SST）
    if (name.toUpperCase().includes("ST")) {
      skipped.push({ code, name, reason: "ST 剔除" });
      continue;
    }

    const rankChg = pickNum(hot.hot_rank_chg ?? hot.hotRankChg);
    if (cfg.requireHotRankUp && !(rankChg > 0)) {
      skipped.push({ code, name, reason: "热榜名次未上升" });
      continue;
    }

    const res = scoreHotCandidate({
      code, name, hot, quote: quoteOf(code),
      bars: input.barsByCode?.[code],
      money: input.moneyByCode?.[code],
      intraday: input.intradayByCode?.[code],
      context: { sectorBoost: sectorBoostOf(code), sentimentFactor: ctx.sentimentFactor },
      config: cfg,
    });

    if (!res.enough) {
      skipped.push({ code, name, reason: res.missing[0] || "日K不足" });
      continue;
    }
    if (res.rejected) {
      skipped.push({ code, name, reason: res.rejected });
      continue;
    }
    if (res.score < cfg.minScore || res.reasons.length === 0) {
      skipped.push({ code, name, reason: `${res.score} 分 < 门槛 ${cfg.minScore}` });
      continue;
    }
    candidates.push({ ...res, hot });
  }

  candidates.sort((a, b) => b.score - a.score || (Number(a.hot?.order) || 0) - (Number(b.hot?.order) || 0));
  return {
    scanned,
    universe: Math.min(cfg.universeSize, hotList.length),
    candidates: candidates.slice(0, cfg.maxCandidates),
    skipped,
  };
}

/** 一句话解释某票为什么没入选/为什么入选（UI tooltip 用） */
export function describeHotCandidate(res) {
  if (!res) return "";
  if (!res.enough) return res.missing?.[0] || "数据不足";
  const hits = (res.reasons || []).join("、");
  const miss = res.missing?.length ? `；缺：${res.missing.join("、")}` : "";
  return `${res.score} 分${hits ? `（${hits}）` : ""}${miss}`;
}