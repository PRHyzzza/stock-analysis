/**
 * marketSentiment — 短线/超短线的「情绪」口径（**纯函数**）
 *
 * 市场情绪把「今天的钱往哪儿走」变成可计算、可解释的量：
 * `sentimentOf()`：全市场情绪温度 → 0-100 分 + 标签 + 环境系数（0.90–1.10）
 *
 * 硬约束：
 * - **只做参考**，不产生买卖指令
 * - 数据缺失就说缺失：`limit_down` 拿不到时给中性分并标注「未知」，不许当 0 家跌停算
 */

import { clamp, curve, round1 } from "./scoreMath.js";

/** 情绪分档（阈值即 UI 文案口径，改这里 UI 自动跟随） */
export const SENTIMENT_LEVELS = Object.freeze([
  { max: 25, label: "冰点", hint: "涨停稀少、炸板多，短线只做最强，宁可空仓" },
  { max: 40, label: "偏弱", hint: "赚钱效应差，追高容易吃面" },
  { max: 60, label: "中性", hint: "结构性行情，看题材和个股位置" },
  { max: 78, label: "回暖", hint: "封板率与连板高度都健康，可以做接力" },
  { max: 101, label: "高潮", hint: "情绪过热，注意分歧与监管风险，别在最高潮加仓" },
]);

/** 情绪分项权重（合计 100） */
export const SENTIMENT_WEIGHTS = Object.freeze({
  seal: 35, // 封板率
  limitUp: 25, // 涨停家数
  limitDown: 15, // 跌停家数（反向）
  breakRate: 15, // 炸板率（反向）
  board: 10, // 最高连板高度
});

/** 数值或 null（0 与「缺失」必须能区分；`Number(null)` 是 0，所以要先挡掉空值） */
function numOrNull(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * 市场情绪 → 0-100 分 + 标签 + 环境系数
 *
 * 分项都走分段线性插值（`curve`），保证档位之间连续、可解释：
 * - 封板率 35 分：40% 归零，65% 得 22，85% 封顶
 * - 涨停家数 25 分：0 家 0 分，60 家 18 分，150 家封顶
 * - 跌停家数 15 分（反向）：0 家满分，30 家只剩 2，60 家归零
 * - 炸板率 15 分（反向）：10% 满分，45% 只剩 4，60% 归零
 * - 最高连板 10 分：3 板 5 分，5 板 9 分，7 板封顶
 *
 * 缺失处理：`limit_down` / `seal_rate` 拿不到时按**中性**给分并在 `missing` 里列出，
 * 绝不按「0 跌停」满分算——那会把「没数据」当成「情绪极好」。
 *
 * @param {object|null} stats `get_market_sentiment` 的返回
 * @returns {{ available: boolean, score: number, label: string, hint: string, factor: number,
 *             parts: object, missing: string[], sealRatePct: number|null, breakRatePct: number|null }}
 */
export function sentimentOf(stats) {
  if (!stats || typeof stats !== "object") {
    return {
      available: false,
      score: 0,
      label: "无数据",
      hint: "未取到当日情绪数据（需要同花顺 API Key）",
      factor: 1,
      parts: {},
      missing: ["all"],
      sealRatePct: null,
      breakRatePct: null,
    };
  }

  const missing = [];
  const limitUp = numOrNull(stats.limit_up) ?? 0;
  const openCount = numOrNull(stats.open_count) ?? 0;
  const touchedRaw = numOrNull(stats.touched);
  // 封板率基数字段缺失时用「涨停 + 炸板」兜底，这比直接当 0 更接近真实
  const touched = touchedRaw != null && touchedRaw > 0 ? touchedRaw : limitUp + openCount;

  const sealRaw = numOrNull(stats.seal_rate);
  const sealPct = sealRaw != null ? sealRaw * 100 : null;
  let sealScore;
  if (sealPct != null) {
    // 65% 只是「正常」，80% 以上才算强：控制点定太松会让普通交易日就报「高潮」
    sealScore = curve(sealPct, [
      [40, 0],
      [55, 8],
      [70, 18],
      [80, 24],
      [90, 35],
    ]);
  } else {
    missing.push("seal_rate");
    sealScore = SENTIMENT_WEIGHTS.seal * 0.5;
  }

  const limitUpScore = curve(limitUp, [
    [0, 0],
    [20, 4],
    [40, 9],
    [60, 14],
    [100, 19],
    [150, 25],
  ]);

  const limitDown = numOrNull(stats.limit_down);
  let limitDownScore;
  if (limitDown != null) {
    limitDownScore = curve(limitDown, [
      [0, 15],
      [5, 12],
      [15, 6],
      [30, 2],
      [60, 0],
    ]);
  } else {
    missing.push("limit_down");
    limitDownScore = SENTIMENT_WEIGHTS.limitDown * 0.55;
  }

  const breakRatePct = touched > 0 ? (openCount / touched) * 100 : null;
  let breakScore;
  if (breakRatePct != null) {
    breakScore = curve(breakRatePct, [
      [10, 14],
      [20, 11],
      [30, 7],
      [45, 3],
      [60, 0],
    ]);
  } else {
    breakScore = SENTIMENT_WEIGHTS.breakRate * 0.5;
  }

  const maxBoard = numOrNull(stats.max_board) ?? 0;
  const boardScore = curve(maxBoard, [
    [0, 0],
    [1, 1],
    [2, 3],
    [3, 5],
    [4, 7],
    [5, 9],
    [7, 10],
  ]);

  const score = round1(
    clamp(sealScore + limitUpScore + limitDownScore + breakScore + boardScore, 0, 100)
  );
  const level = SENTIMENT_LEVELS.find((l) => score < l.max) || SENTIMENT_LEVELS[0];

  // 环境系数：以 50 分为中性锚点（系数 1.0），0 分 0.90、100 分 1.10。
  // 乘系数而不是直接加减分，是为了让「个股强度」的排序不被情绪整体掩盖。
  const factor = Math.round(clamp(1 + (score - 50) / 500, 0.9, 1.1) * 100) / 100;

  return {
    available: true,
    score,
    label: level.label,
    hint: level.hint,
    factor,
    parts: {
      seal: round1(sealScore),
      limitUp: round1(limitUpScore),
      limitDown: round1(limitDownScore),
      breakRate: round1(breakScore),
      board: round1(boardScore),
    },
    missing,
    sealRatePct: sealPct != null ? round1(sealPct) : null,
    breakRatePct: breakRatePct != null ? round1(breakRatePct) : null,
  };
}

/**
 * 情绪 → 一句话（UI 摘要）
 * 缺失字段必须写出来，否则用户会以为「没有跌停」而不是「没拿到跌停数据」。
 */
export function describeSentiment(s) {
  if (!s || !s.available) return "情绪数据不可用";
  const bits = [
    `封板率 ${s.sealRatePct != null ? s.sealRatePct.toFixed(0) + "%" : "—"}`,
    `炸板率 ${s.breakRatePct != null ? s.breakRatePct.toFixed(0) + "%" : "—"}`,
  ];
  if (s.missing?.length) bits.push(`缺 ${s.missing.join("/")}`);
  return `${s.score} 分 · ${s.label}（${bits.join("，")}）`;
}
