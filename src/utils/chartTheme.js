/**
 * 图表配色唯一真源（JS 侧）
 *
 * 为什么需要这个文件：`lightweight-charts` 画在 canvas 上，读不到 CSS 变量，
 * 所以图表配色必须是 JS 字面量。为了不让各图表组件各写一份十六进制（历史上有 4 份，
 * 同一根均线在两个弹窗里不同色），所有 canvas 配色统一在此登记。
 *
 * 与 `src/assets/main.css` 的 `:root` 的关系：
 * - 语义色（红涨绿跌、紫强调色等）直接取 main.css 的令牌值，改动时两边一起改；
 * - canvas 专用色（均线、一目均衡表、十字线、网格）**只登记在本文件**——
 *   CSS 变量读不到 canvas，在 main.css 里再写一份只会变成第二份真源。
 *   main.css 只保留 CSS 侧确实要读的几个（--chart-open / --chart-vwap / --chart-scrim /
 *   --signal-*），取值与本文件一致。
 *
 * 约定：图表组件禁止自己写十六进制，新增颜色先加到这里。
 */

/** A 股惯例：红涨绿跌（与 main.css 的 --red / --green 同值） */
export const UP = "#e74c3c";
export const DOWN = "#27ae60";

/** 涨跌色的半透明档（成交量柱、云带、支撑阻力线） */
export const UP_SOFT = "rgba(231, 76, 60, 0.4)";
export const DOWN_SOFT = "rgba(39, 174, 96, 0.4)";

/** 图表骨架：背景 / 文字 / 网格 / 边框 / 十字线 */
export const CHART_BG = "#ffffff";
export const CHART_TEXT = "#777b86";
export const CHART_GRID = "rgba(163, 166, 175, 0.12)";
export const CHART_BORDER = "rgba(163, 166, 175, 0.2)";
export const CHART_CROSSHAIR = "#8b8c8d";
export const CHART_CROSSHAIR_LABEL = "#4c4c4c";
/** 中性灰基色（成交量柱的「平盘」档、价格线等） */
export const CHART_BORDER_BASE = "#a3a6af";

/** 标记色：成本线 / 加入自选箭头等 */
export const MARKER = "#f0b429";

/** 均线配色（按周期） */
export const MA_COLORS = {
  5: "#ff4500",
  10: "#1a73e8",
  20: "#9c27b0",
  30: "#00acc1",
  60: "#e67e22",
  120: "#2ecc71",
  250: "#e74c3c",
};

/** 一目均衡表五线 */
export const ICHIMOKU_COLORS = {
  tenkan: "#ef6c00", // 转换线
  kijun: "#1565c0", // 基准线
  senkouA: "#00897b", // 先行带A
  senkouB: "#8d6e63", // 先行带B
  chikou: "#9e9e9e", // 迟行线（虚线）
};

/** 分时图专用：今开 / 均价 / 昨收 */
export const OPEN_COLOR = "#2196f3";
export const VWAP_COLOR = "#9c27b0";
export const PREV_CLOSE = "rgba(128, 134, 142, 0.55)";

/**
 * 量价信号标记色（`useVolumeSignals.js` 与 `IntradayChart.vue` 图例共用）
 *
 * 分时图信号标记按**形状分层配色**（橙圆点=预警⚠、箭头=突破/破位、方块=背离），
 * 图例色块必须与 canvas 上 marker 的实际颜色一致——两处各写一份十六进制迟早走样，
 * 故统一在此登记，`useVolumeSignals.js` 与图例都从这里取。
 */
export const SIGNAL_ALERT = "#f39c12"; // 预警⚠（橙圆点）
export const SIGNAL_BREAK = "#c0392b"; // 突破↑
export const SIGNAL_BREAKDOWN = "#1e8449"; // 破位↓
export const SIGNAL_TOP_DIV = "#2c3e50"; // 顶背离
export const SIGNAL_BOTTOM_DIV = "#16a085"; // 底背离

/** 资金流柱 / 均线（MoneyFlowChart） */
export const FLOW_MA = "#8b5cf6";

/** 品牌主色（= main.css 的 --rust）：对比图的恒生线等 */
export const RUST = "#5d2a1a";

/** 把十六进制色按给定透明度转成 rgba（图表线条淡出用） */
export function fadeColor(hex, opacity) {
  const n = parseInt(hex.slice(1), 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return `rgba(${r}, ${g}, ${b}, ${opacity})`;
}
