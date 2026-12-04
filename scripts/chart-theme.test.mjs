/**
 * utils/chartTheme.js 单测 —— 锁定「图表配色唯一真源」口径。
 *
 * 为什么值得锁：
 *  - lightweight-charts 画在 canvas 上读不到 CSS 变量，配色只能是 JS 字面量。
 *    历史上 4 个图表组件各写一份十六进制，同一根均线在两个弹窗里不同色、
 *    信号图例色块与图上 marker 不同色都是这么来的——这里锁住「只有一份」；
 *  - 信号标记色被 useVolumeSignals.js（画 marker）与 IntradayChart.vue（图例色块）
 *    两侧消费，一旦漂移就会「图例说橙、图上是红」；
 *  - fadeColor 是纯函数，透明度拼错会产出非法 rgba 导致整条线不画。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  UP, DOWN, UP_SOFT, DOWN_SOFT,
  MA_COLORS, ICHIMOKU_COLORS,
  SIGNAL_ALERT, SIGNAL_BREAK, SIGNAL_BREAKDOWN,
  SIGNAL_TOP_DIV, SIGNAL_BOTTOM_DIV,
  CHART_BORDER_BASE, fadeColor,
} from "../src/utils/chartTheme.js";

/** 取出所有导出常量里的色值（用于「不得出现意外色值」的守卫） */
const ALL = {
  UP, DOWN, UP_SOFT, DOWN_SOFT,
  ...MA_COLORS, ...ICHIMOKU_COLORS,
  SIGNAL_ALERT, SIGNAL_BREAK, SIGNAL_BREAKDOWN,
  SIGNAL_TOP_DIV, SIGNAL_BOTTOM_DIV, CHART_BORDER_BASE,
};

test("A 股惯例：涨红跌绿，且与 main.css 的 --red/--green 同值", () => {
  assert.equal(UP, "#e74c3c");
  assert.equal(DOWN, "#27ae60");
  // 0 涨跌不得借用涨跌色（§7.31：0 走 --text-muted，由 .flat 承担）
  assert.notEqual(UP, DOWN);
});

test("均线配色覆盖设置里可选的全部周期，且互不重复", () => {
  // useSettings 的 klineMaPeriods 可选值
  for (const p of [5, 10, 20, 30, 60, 120, 250]) {
    assert.ok(MA_COLORS[p], `MA${p} 缺少配色`);
    assert.match(MA_COLORS[p], /^#[0-9a-f]{6}$/i);
  }
  const vals = Object.values(MA_COLORS);
  assert.equal(new Set(vals).size, vals.length, "均线配色出现重复，legend 会分不清");
});

test("一目均衡表五线齐备且互不重复", () => {
  const keys = Object.keys(ICHIMOKU_COLORS).sort();
  assert.deepEqual(keys, ["chikou", "kijun", "senkouA", "senkouB", "tenkan"]);
  const vals = Object.values(ICHIMOKU_COLORS);
  assert.equal(new Set(vals).size, vals.length);
});

test("量价信号标记色：图例与 marker 共用同一份，不与涨跌色混淆", () => {
  // 预警用橙色（§5：橙圆点=预警⚠），不得等于红/绿，否则与涨跌方向混淆
  assert.notEqual(SIGNAL_ALERT, UP);
  assert.notEqual(SIGNAL_ALERT, DOWN);
  // 突破/破位用深色，与亮色的陷阱方块区分
  assert.notEqual(SIGNAL_BREAK, UP);
  assert.notEqual(SIGNAL_BREAKDOWN, DOWN);
  // 背离用冷色系
  assert.notEqual(SIGNAL_TOP_DIV, SIGNAL_BOTTOM_DIV);
  assert.notEqual(SIGNAL_TOP_DIV, UP);
});

test("fadeColor: 十六进制转 rgba，通道值正确", () => {
  assert.equal(fadeColor("#e74c3c", 0.4), "rgba(231, 76, 60, 0.4)");
  assert.equal(fadeColor("#27ae60", 1), "rgba(39, 174, 96, 1)");
  assert.equal(fadeColor("#000000", 0), "rgba(0, 0, 0, 0)");
  assert.equal(fadeColor("#ffffff", 0.5), "rgba(255, 255, 255, 0.5)");
});

test("fadeColor: 透明度可低于 0.15（支撑阻力线淡出下限由调用方 clamp）", () => {
  const out = fadeColor(UP, 0.15);
  assert.equal(out, "rgba(231, 76, 60, 0.15)");
});

test("半透明档与 fadeColor 同源（避免两处各写一份 rgba）", () => {
  assert.equal(UP_SOFT, fadeColor(UP, 0.4));
  assert.equal(DOWN_SOFT, fadeColor(DOWN, 0.4));
});

test("所有登记色值均为合法十六进制或 rgba（拼错会让整条线不画）", () => {
  for (const [name, v] of Object.entries(ALL)) {
    assert.match(
      v,
      /^(#[0-9a-f]{6}|rgba\(\d{1,3}, \d{1,3}, \d{1,3}, [\d.]+\))$/i,
      `${name} 色值非法: ${v}`
    );
  }
});

test("中性灰基色与涨跌色无关（成交量「平盘」档不得染红绿）", () => {
  assert.equal(CHART_BORDER_BASE, "#a3a6af");
  assert.notEqual(CHART_BORDER_BASE, UP);
  assert.notEqual(CHART_BORDER_BASE, DOWN);
});
