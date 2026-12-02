/**
 * utils/compareSeries.js 单测 —— 锁定「共同交易日对齐 / 重基 100 / 滚动相关」口径。
 *
 * 为什么值得锁：
 *  - 重基 100 的基准日一旦错位（用各自首日而不是共同首日），两条线起点不在 100，
 *    读者会误判谁强谁弱；
 *  - 滚动相关如果对「价格水平」而不是「日收益率」计算，趋势会造出伪相关；
 *  - 区间换算用的本地日期，一旦退回 toISOString 会在东八区凌晨错一天（§7.13）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  alignByDate,
  rebaseTo100,
  pctReturns,
  rollingCorrelation,
  latestCorrelation,
  rangeToParams,
  formatLocalDate,
} from "../src/utils/compareSeries.js";

test("alignByDate: 只保留共同交易日，按日期升序与两侧配对", () => {
  const hsi = [
    { date: "2026-01-02", close: 20000 },
    { date: "2026-01-03", close: 20100 }, // 美元侧缺这天（美股/汇率休市差异）
    { date: "2026-01-06", close: 20500 },
  ];
  const fx = [
    { date: "2026-01-02", close: 7.1 },
    { date: "2026-01-06", close: 7.2 },
    { date: "2026-01-07", close: 7.25 }, // 恒指侧缺这天
  ];
  const r = alignByDate(hsi, fx);
  assert.deepEqual(r.dates, ["2026-01-02", "2026-01-06"]);
  assert.equal(r.left.length, 2);
  assert.equal(r.right.length, 2);
  assert.equal(r.left[1].close, 20500);
  assert.equal(r.right[1].close, 7.2);
});

test("alignByDate: 空/非数组输入不抛错", () => {
  assert.deepEqual(alignByDate(null, undefined), { dates: [], left: [], right: [] });
});

test("rebaseTo100: 以首日收盘为基准折成 100", () => {
  const s = [
    { date: "d0", close: 20000 },
    { date: "d1", close: 21000 },
    { date: "d2", close: 19000 },
  ];
  const out = rebaseTo100(s);
  assert.equal(out[0].value, 100);
  assert.equal(out[1].value, 105);
  assert.equal(out[2].value, 95);
});

test("rebaseTo100: 首日缺失/非正 → 空数组（不拿脏基数画图）", () => {
  assert.deepEqual(rebaseTo100([]), []);
  assert.deepEqual(rebaseTo100([{ date: "d0", close: 0 }]), []);
  assert.deepEqual(rebaseTo100([{ date: "d0", close: -5 }]), []);
});

test("pctReturns: 简单收益率，长度 = 输入 - 1", () => {
  const r = pctReturns([100, 110, 99]);
  assert.equal(r.length, 2);
  assert.ok(Math.abs(r[0] - 0.1) < 1e-12);
  assert.ok(Math.abs(r[1] - (99 / 110 - 1)) < 1e-12);
});

test("rollingCorrelation: 完全正相关=1，完全负相关=-1，窗口不足为 null", () => {
  const x = [1, 2, 3, 4, 5];
  const pos = rollingCorrelation(x, [2, 4, 6, 8, 10], 5);
  assert.equal(pos.slice(0, 4).every((v) => v == null), true);
  assert.ok(Math.abs(pos[4] - 1) < 1e-12);

  const neg = rollingCorrelation(x, [5, 4, 3, 2, 1], 5);
  assert.ok(Math.abs(neg[4] + 1) < 1e-12);

  const short = rollingCorrelation([1, 2], [1, 2], 5);
  assert.deepEqual(short, [null, null]);
});

test("latestCorrelation: 取最后一个非空值", () => {
  assert.equal(latestCorrelation([null, null, 0.3, 0.4]), 0.4);
  assert.equal(latestCorrelation([null, null]), null);
  assert.equal(latestCorrelation(null), null);
});

test("rangeToParams: 只做 1/2/3/5/10 年，换算 from/to（本地日期，不错位）", () => {
  const today = new Date(2026, 11, 2); // 2026-12-02（本地）
  assert.equal(formatLocalDate(today), "2026-12-02");

  assert.deepEqual(rangeToParams("1y", today), { from: "2025-11-22", to: "2026-12-02" });
  assert.deepEqual(rangeToParams("2y", today), { from: "2024-11-22", to: "2026-12-02" });
  assert.deepEqual(rangeToParams("3y", today), { from: "2023-11-22", to: "2026-12-02" });
  assert.deepEqual(rangeToParams("5y", today), { from: "2021-11-22", to: "2026-12-02" });
  assert.deepEqual(rangeToParams("10y", today), { from: "2016-11-22", to: "2026-12-02" });

  // 非法区间回退 1y
  assert.deepEqual(rangeToParams("bogus", today), { from: "2025-11-22", to: "2026-12-02" });
});

test("rangeToParams: 月末日期回退不溢出到下一月", () => {
  const today = new Date(2026, 2, 31); // 2026-03-31
  // 5 年前 = 2021-03-31，再往前 10 天 = 2021-03-21
  assert.deepEqual(rangeToParams("5y", today), { from: "2021-03-21", to: "2026-03-31" });
});
