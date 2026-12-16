/**
 * utils/screenerFilters.js 单测 —— 质量筛选的通过/否决与相对强度口径。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildIndexContext,
  evaluateScreenerFilters,
} from "../src/utils/screenerFilters.js";

function makeBars(n = 130, options = {}) {
  const { start = 50, step = 0.4, volume = 1_000_000, lastVolume = null } = options;
  const bars = [];
  for (let i = 0; i < n; i++) {
    const close = start + step * i;
    bars.push({
      date: `D${String(i).padStart(3, "0")}`,
      open: close - 0.1,
      high: close + 1,
      low: close - 1,
      close,
      volume: lastVolume != null && i >= n - 5 ? lastVolume : volume,
      turnover: 0,
    });
  }
  return bars;
}

function makeRes(price, upper, lower) {
  return { latest: { price }, cloud: { upper, lower } };
}

function makeIndex(n = 130, start = 3000, step = 1) {
  return Array.from({ length: n }, (_, i) => ({
    date: `D${String(i).padStart(3, "0")}`,
    close: start + step * i,
  }));
}

test("趋势向上、量能放大、跑赢指数时整体通过", () => {
  const bars = makeBars(130, { lastVolume: 2_000_000 });
  const last = bars[bars.length - 1].close;
  const out = evaluateScreenerFilters(
    bars,
    makeRes(last, last * 0.95, last * 0.92),
    { index: buildIndexContext(makeIndex()) }
  );
  assert.equal(out.pass, true, out.reasons.join(" / "));
  assert.equal(out.checks.relative.available, true);
  assert.equal(out.checks.relative.pass, true);
});

test("距云上沿超过 10% 时判为追高", () => {
  const bars = makeBars();
  const last = bars[bars.length - 1].close;
  const out = evaluateScreenerFilters(
    bars,
    makeRes(last, last * 0.8, last * 0.78),
    { index: buildIndexContext(makeIndex()) }
  );
  assert.equal(out.checks.noChase.pass, false);
});

test("云太薄时否决", () => {
  const bars = makeBars();
  const last = bars[bars.length - 1].close;
  const out = evaluateScreenerFilters(
    bars,
    makeRes(last, last * 0.95, last * 0.949),
    { index: buildIndexContext(makeIndex()) }
  );
  assert.equal(out.checks.cloudThickness.pass, false);
});

test("均线未多头排列时否决；量能未放大时否决", () => {
  const bars = makeBars(130, { start: 150, step: -0.4 });
  const last = bars[bars.length - 1].close;
  const out = evaluateScreenerFilters(
    bars,
    makeRes(last, last * 0.95, last * 0.92),
    { index: buildIndexContext(makeIndex()) }
  );
  assert.equal(out.checks.ma.pass, false);
  assert.equal(out.checks.volume.pass, false);
});

test("20 日跑输指数时相对强度否决", () => {
  const bars = makeBars(130, { lastVolume: 2_000_000 });
  const last = bars[bars.length - 1].close;
  const out = evaluateScreenerFilters(
    bars,
    makeRes(last, last * 0.95, last * 0.92),
    { index: buildIndexContext(makeIndex(130, 3000, 30)) }
  );
  assert.equal(out.checks.relative.available, true);
  assert.equal(out.checks.relative.pass, false);
});

test("相对强度原因文案带对比指数名（行业指数口径）", () => {
  const bars = makeBars(130, { lastVolume: 2_000_000 });
  const last = bars[bars.length - 1].close;
  const out = evaluateScreenerFilters(
    bars,
    makeRes(last, last * 0.95, last * 0.92),
    { index: buildIndexContext(makeIndex(130, 3000, 30)), indexLabel: "半导体" }
  );
  assert.match(out.checks.relative.reason, /相对半导体/);
});

test("指数缺失时相对强度中性放行，不静默否决", () => {
  const bars = makeBars(130, { lastVolume: 2_000_000 });
  const last = bars[bars.length - 1].close;
  const out = evaluateScreenerFilters(
    bars,
    makeRes(last, last * 0.95, last * 0.92),
    {}
  );
  assert.equal(out.checks.relative.available, false);
  assert.equal(out.checks.relative.pass, true);
  assert.equal(out.pass, true, out.reasons.join(" / "));
});

test("港股成交额口径未统一时流动性中性放行", () => {
  const bars = makeBars(130, { start: 1, step: 0.005, volume: 1000 });
  const last = bars[bars.length - 1].close;
  const out = evaluateScreenerFilters(
    bars,
    makeRes(last, last * 0.95, last * 0.92),
    { amountMultiplier: null }
  );
  assert.equal(out.checks.liquidity.available, false);
  assert.equal(out.checks.liquidity.pass, true);
});

test("现价低于 2 元或 20 日均额不足 1 亿时否决", () => {
  const bars = makeBars(130, { start: 1, step: 0.005, volume: 1000 });
  const last = bars[bars.length - 1].close;
  const out = evaluateScreenerFilters(
    bars,
    makeRes(last, last * 0.95, last * 0.92),
    { index: buildIndexContext(makeIndex()) }
  );
  assert.equal(out.checks.price.pass, false);
  assert.equal(out.checks.liquidity.pass, false);
});