import { test } from "node:test";
import assert from "node:assert/strict";
import { ichimokuCellState, ICHIMOKU_MIN_BARS } from "../src/utils/ichimokuState.js";

function trendBars(n, rise = 1) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const c = 10 + i * rise;
    out.push({ date: `d${i}`, high: c + 0.5, low: c - 0.5, close: c });
  }
  return out;
}

test("一目列：日K不足 78 根返回 nodata", () => {
  const s = ichimokuCellState(trendBars(ICHIMOKU_MIN_BARS - 1));
  assert.equal(s.state, "nodata");
  assert.equal(s.label, "—");
});

test("一目列：持续上涨判定三役好転", () => {
  const s = ichimokuCellState(trendBars(100));
  assert.equal(s.state, "bullish");
  assert.equal(s.label, "三役好転");
  assert.match(s.title, /数据截至 d99/);
});

test("一目列：横盘三役为 0 显示 —", () => {
  const bars = trendBars(100, 0);
  const s = ichimokuCellState(bars);
  assert.equal(s.state, "other");
  assert.equal(s.label, "—");
});
