import { ichimoku, threeRolesSeries } from "./ichimoku.js";

/** 一目三役所需最少日K根数（52+26） */
export const ICHIMOKU_MIN_BARS = 78;
/** 本地历史库单票取数上限（最新一根只依赖最近 78 根，140 根足够） */
export const ICHIMOKU_KLINE_LIMIT = 140;

/**
 * 把一只票的日K收敛成表格单元格状态（一目列统一口径）
 * @param {Array} bars 日K（含 high/low/close/date）
 * @returns {{state:"bullish"|"near"|"other"|"nodata", label:string, title:string}}
 */
export function ichimokuCellState(bars) {
  if (!Array.isArray(bars) || bars.length < ICHIMOKU_MIN_BARS) {
    return {
      state: "nodata",
      label: "—",
      title: `本地日K ${bars?.length || 0} 根，不足 ${ICHIMOKU_MIN_BARS} 根（可在「一目」同步全市场日K）`,
    };
  }
  const res = ichimoku(bars);
  if (!res.ready) {
    return { state: "nodata", label: "—", title: "云未成形，无法判定三役" };
  }
  const roles = threeRolesSeries(res, 5);
  const latest = roles.latest;
  if (!latest) {
    return { state: "nodata", label: "—", title: "迟行线缺 26 根前收盘参照" };
  }
  const lastDate = bars[bars.length - 1]?.date || "";
  const missing = [];
  if (!latest.tenkanAbove) missing.push("转换线≤基准线");
  if (!latest.chikouAbove) missing.push("迟行≤26根前收盘");
  if (!latest.above) missing.push("价格不在云上");
  const detail = latest.bullish
    ? `三役好転${roles.isFresh ? "（刚转）" : ""}`
    : `${latest.count}/3（差：${missing.join("、")}）`;
  return {
    state: latest.bullish ? "bullish" : latest.count >= 1 ? "near" : "other",
    label: latest.bullish ? "三役好転" : latest.count >= 1 ? `${latest.count}/3` : "—",
    title: `${detail} · 数据截至 ${lastDate}`,
  };
}
