/**
 * utils/ichimoku.js 单测 —— 锁定「一目均衡表五条线 + 位移对齐 + 云/三役判定」口径。
 *
 * 为什么值得锁：
 *  - 先行带前移 26 根、迟行线后移 26 根是最易写反的地方（画到未来/过去方向错），
 *    而图表上一旦画错，肉眼很难判断是数据错还是位移错。
 *  - 这里用「收盘价 = 下标、high=close+1、low=close-1」的严格递增序列，
 *    每一根的中值都能手算出闭式结果，位移错位会立刻让断言失败。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { ichimoku, cloudPositionLabel, ichimokuBias, threeRolesSeries } from "../src/utils/ichimoku.js";

/** 构造严格递增序列：close[i]=i，high=close+1，low=close-1 */
function makeBars(n) {
  const bars = [];
  for (let i = 0; i < n; i++) {
    bars.push({ high: i + 1, low: i - 1, close: i });
  }
  return bars;
}

/** 构造严格递减序列：close[i]=100-i */
function makeBearishBars(n) {
  const bars = [];
  for (let i = 0; i < n; i++) {
    const c = 100 - i;
    bars.push({ high: c + 1, low: c - 1, close: c });
  }
  return bars;
}

test("转换线/基准线：窗口中值 + 预热期为 null", () => {
  const res = ichimoku(makeBars(100));
  // p=9 → mid = i + (1-9)/2 = i-4
  assert.equal(res.lines.tenkan[8], 4);
  assert.equal(res.lines.tenkan[7], null); // 不足 9 根
  // p=26 → mid = i + (1-26)/2 = i-12.5
  assert.equal(res.lines.kijun[25], 12.5);
  assert.equal(res.lines.kijun[24], null);
});

test("先行带A/B 前移 26 根：画在第 i 根的值来自原始第 i-26 根", () => {
  const res = ichimoku(makeBars(100));
  // spanA[25] = (tenkan[25]+kijun[25])/2 = (21+12.5)/2 = 16.75
  assert.equal(res.raw.senkouA[25], 16.75);
  // 前移后，画在第 51 根
  assert.equal(res.lines.senkouA[51], 16.75);
  assert.equal(res.lines.senkouA[50], null); // 位移 + 预热双重不足
  // spanB[51] = 51 + (1-52)/2 = 51-25.5 = 25.5，前移后画在第 77 根
  assert.equal(res.raw.senkouB[51], 25.5);
  assert.equal(res.lines.senkouB[77], 25.5);
});

test("迟行线后移 26 根：第 i 根的值 = 第 i+26 根收盘，末尾 26 根为 null", () => {
  const res = ichimoku(makeBars(100));
  assert.equal(res.lines.chikou[0], 26); // close[26]
  assert.equal(res.lines.chikou[73], 99); // close[99]
  assert.equal(res.lines.chikou[74], null); // 无未来收盘
  assert.equal(res.lines.chikou[99], null);
});

test("当前形态：价格、云上下沿、云位置、TK、迟行、三役齐全", () => {
  const res = ichimoku(makeBars(100));
  assert.equal(res.ready, true);
  assert.equal(res.latest.price, 99);
  assert.equal(res.latest.tenkan, 95); // 99-4
  assert.equal(res.latest.kijun, 86.5); // 99-12.5
  // senkouA[99] = spanA[73] = (69+60.5)/2 = 64.75；senkouB[99] = spanB[73] = 47.5
  assert.equal(res.latest.senkouA, 64.75);
  assert.equal(res.latest.senkouB, 47.5);
  assert.equal(res.cloud.upper, 64.75);
  assert.equal(res.cloud.lower, 47.5);
  assert.equal(res.cloud.position, "above");
  assert.equal(res.cloud.bullish, true); // A > B
  assert.equal(res.tk.tenkanAbove, true);
  assert.equal(res.chikou.above, true); // 99 > close[73]=73
  assert.equal(res.threeRoles.bullish, true);
  assert.equal(res.threeRoles.bearish, false);
});

test("数据不足：ready=false 且云上下沿为 null，不抛异常", () => {
  const res = ichimoku(makeBars(40)); // 少于 52+26
  assert.equal(res.ready, false);
  assert.equal(res.latest.senkouA, null);
  assert.equal(res.cloud.upper, null);
  assert.equal(res.cloud.position, null);
  assert.equal(res.threeRoles.bullish, false);
});

test("空输入 / 非法值不抛异常", () => {
  const empty = ichimoku([]);
  assert.equal(empty.ready, false);
  assert.equal(empty.latest.price, null);
  const dirty = ichimoku([{ high: 1, low: 0, close: 0.5 }, { high: NaN, low: 0, close: 0.6 }]);
  assert.ok(Array.isArray(dirty.lines.tenkan));
});

test("云位置标签", () => {
  assert.equal(cloudPositionLabel("above"), "云上");
  assert.equal(cloudPositionLabel("inside"), "云中");
  assert.equal(cloudPositionLabel("below"), "云下");
  assert.equal(cloudPositionLabel(null), "--");
});

test("综合倾向：多头排列判「看多」（4 项全多）", () => {
  const res = ichimoku(makeBars(100));
  const bias = ichimokuBias(res);
  assert.equal(bias.complete, true);
  assert.equal(bias.score, 4); // 价格在云上 + 转>基 + 迟行在上 + 阳云
  assert.equal(bias.bullCount, 4);
  assert.equal(bias.bearCount, 0);
  assert.equal(bias.verdict, "看多");
});

test("综合倾向：空头排列判「看空」（4 项全空）", () => {
  const res = ichimoku(makeBearishBars(100));
  const bias = ichimokuBias(res);
  assert.equal(bias.complete, true);
  assert.equal(bias.score, -4);
  assert.equal(bias.verdict, "看空");
});

test("综合倾向：云未成形时不硬凑，返回「中性」+complete=false", () => {
  const bias = ichimokuBias(ichimoku(makeBars(40)));
  assert.equal(bias.complete, false);
  assert.equal(bias.verdict, "中性");
  assert.equal(bias.score, 0);
});

test("三役逐根序列：多头排列从第 77 根起持续好転，起点早于可比较窗口", () => {
  const res = ichimoku(makeBars(100));
  const s = threeRolesSeries(res, 5);
  assert.equal(s.validCount, 23); // 云成形需 77 根 → 第 77~99 根
  assert.equal(s.series[76], null);
  assert.equal(s.latest.count, 3);
  assert.equal(s.latest.bullish, true);
  assert.equal(s.series[77].bullish, true);
  assert.equal(s.bullishSince, 77);
  assert.equal(s.bullishBarsAgo, 22);
  // 起点之前没有可比较的 K 线，不能断言「22 根前刚转」
  assert.equal(s.sinceConfirmed, false);
  assert.equal(s.isFresh, false);
});

test("三役逐根序列：空头排列三役逆転", () => {
  const res = ichimoku(makeBearishBars(100));
  const s = threeRolesSeries(res);
  assert.equal(s.latest.count, 0);
  assert.equal(s.latest.bullish, false);
  assert.equal(s.latest.bearish, true);
  assert.equal(s.bullishSince, null);
});

test("三役逐根序列：先横盘后上涨，能定位「刚转」的起点与 2/3 间近", () => {
  const bars = [];
  // 前 80 根完全横盘：三线合一、价格落在云中，三项全不满足
  for (let i = 0; i < 80; i++) {
    bars.push({ high: 101, low: 99, close: 100 });
  }
  // 之后线性上涨
  for (let i = 80; i < 120; i++) {
    const c = 101 + (i - 80);
    bars.push({ high: c + 1, low: c - 1, close: c });
  }
  const res = ichimoku(bars);
  const s = threeRolesSeries(res, 5);

  assert.equal(s.latest.count, 3);
  assert.equal(s.latest.bullish, true);
  // 上涨初期只有「价格在云上 + 迟行在上」= 2/3，转换线尚未越过基准线
  assert.equal(s.series[80].count, 2);
  assert.equal(s.series[80].above, true);
  assert.equal(s.series[80].tenkanAbove, false);
  // 横盘 K 掉出转换线窗口后（第 88 根）才转为完整好転
  assert.equal(s.series[87].bullish, false);
  assert.equal(s.series[88].bullish, true);
  assert.equal(s.bullishSince, 88);
  assert.equal(s.bullishBarsAgo, 119 - 88);
  assert.equal(s.sinceConfirmed, true);
  assert.equal(s.isFresh, false); // 已好転 31 根，超出 5 根窗口
  assert.equal(threeRolesSeries(res, 31).isFresh, true);
});

test("三役逐根序列：空输入不抛异常", () => {
  const s = threeRolesSeries(ichimoku([]));
  assert.deepEqual(s.series, []);
  assert.equal(s.latest, null);
  assert.equal(s.isFresh, false);
  assert.equal(threeRolesSeries(null).bullishSince, null);
});
