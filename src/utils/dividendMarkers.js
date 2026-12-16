/**
 * 把同花顺复权事件（除权除息日）映射为 K 线标记。
 * 日 K 必须与交易日精确匹配；周/月 K 取日期 >= 除权日的第一根（该周期包含除权日）。
 * 分钟周期不标（除权是日级事件）。
 * shortcut: 横轴日期口径若与"周期结束日"不同会偏一根，升级为按周/月区间归属时改这里。
 */
export function buildDividendMarkers(events, bars, period = "day") {
  if (!["day", "week", "month"].includes(period)) return [];
  if (!Array.isArray(events) || !Array.isArray(bars) || !events.length || !bars.length) return [];
  const dates = bars.map((b) => String(b?.date ?? ""));
  const out = [];
  const used = new Set();
  for (const ev of events) {
    const d = String(ev?.date ?? "");
    if (!d) continue;
    const idx = period === "day" ? dates.indexOf(d) : dates.findIndex((x) => x >= d);
    if (idx < 0 || used.has(idx)) continue;
    used.add(idx);
    out.push({
      time: dates[idx],
      position: "aboveBar",
      color: "#c2410c",
      shape: "circle",
      text: "除权",
      size: 1,
    });
  }
  return out;
}
