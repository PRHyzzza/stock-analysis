import test from "node:test";
import assert from "node:assert/strict";
import { buildDividendMarkers } from "../src/utils/dividendMarkers.js";

const bars = [
  { date: "2026-06-10" },
  { date: "2026-06-11" },
  { date: "2026-06-12" },
];
const events = [
  { date: "2026-06-11", dividendPerShare: 0.5, bonusPerShare: 0, allotmentRatio: 0 },
  { date: "2026-06-12", dividendPerShare: 0.1, bonusPerShare: 0, allotmentRatio: 0 },
  { date: "2026-06-11", dividendPerShare: 0.2, bonusPerShare: 0, allotmentRatio: 0 },
];

test("日 K 精确匹配除权日并丢档当日重复事件", () => {
  const out = buildDividendMarkers(events, bars, "day");
  assert.equal(out.length, 2);
  assert.equal(out[0].time, "2026-06-11");
  assert.equal(out[0].text, "除权");
});

test("周末/月 K 取日期 >= 除权日的第一根", () => {
  const out = buildDividendMarkers(
    [{ date: "2026-06-10", dividendPerShare: 1 }],
    bars.slice(0, 2),
    "week"
  );
  assert.equal(out.length, 1);
  assert.equal(out[0].time, "2026-06-10");
});

test("分钟周期与空数据不生成标记", () => {
  assert.deepEqual(buildDividendMarkers(events, bars, "m5"), []);
  assert.deepEqual(buildDividendMarkers([], bars, "day"), []);
});
