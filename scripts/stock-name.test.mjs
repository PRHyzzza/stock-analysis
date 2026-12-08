/**
 * utils/stockName.js 单测 —— ST 判定只认名称开头，避免漏剔/误伤。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { isSTName } from "../src/utils/stockName.js";

test("ST / *ST / S*ST / SST 均识别（含除权前缀与空白）", () => {
  for (const name of ["ST华微", "*ST美谷", "S*ST前锋", "SST天海", " XD*ST 云网", "XRST三圣"]) {
    assert.equal(isSTName(name), true, name);
  }
});

test("普通名称与空值不误判", () => {
  for (const name of ["贵州茅台", "宁德时代", "ST", "", null, undefined, "测试ST"]) {
    // 单独的 "ST" 也算 ST 名称；其余普通名称/空值不应命中
    const expect = name === "ST";
    assert.equal(isSTName(name), expect, String(name));
  }
});

test("ST 出现在名称中间不误伤", () => {
  assert.equal(isSTName("中ST科技"), false);
  assert.equal(isSTName("国泰ST"), false);
});