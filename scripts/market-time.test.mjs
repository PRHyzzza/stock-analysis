/**
 * utils/marketTime.js 盘后固定价格交易单测
 *
 * 锁的是状态胶囊的盘后标注口径：15:05-15:30 作为附加字段暴露，
 * 但 `state` 保持 `post`、`isTradingHours()` 不扩大（避免影响盘外零请求）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  AFTER_HOURS,
  getMarketStatus,
  isTradingHours,
} from "../src/utils/marketTime.js";

/** 2026-11-04 是周三；day=7/8 分别是周六、周日 */
function at(h, m, day = 4) {
  return new Date(2026, 10, day, h, m);
}

test("盘后 — 窗口常量为 15:05-15:30（前 5 分钟不撮合）", () => {
  assert.equal(AFTER_HOURS.startAt, "15:05");
  assert.equal(AFTER_HOURS.endAt, "15:30");
  assert.equal(AFTER_HOURS.startMinute, 905);
  assert.equal(AFTER_HOURS.endMinute, 930);
});

test("盘后 — 不改变 getMarketStatus.state，也不扩大 isTradingHours", () => {
  const s = getMarketStatus("600519", at(15, 10));
  assert.equal(s.state, "post", "盘后仍是 post，避免影响全局降频与状态渲染");
  assert.equal(s.afterHours, true);
  assert.equal(s.afterHoursStartAt, "15:05");
  assert.equal(s.afterHoursEndAt, "15:30");
  assert.equal(isTradingHours("600519", at(15, 10)), false, "盘后不属于连续竞价，轮询口径不变");
  assert.equal(getMarketStatus("600519", at(15, 4)).afterHours, false);
  assert.equal(getMarketStatus("600519", at(15, 31)).afterHours, false);
  assert.equal(getMarketStatus("600519", at(10, 0)).afterHours, false);
  assert.equal(getMarketStatus("600519", at(10, 0)).state, "open", "上午仍在连续竞价");
});

test("盘后 — 非交易日不标盘后，港股不标盘后", () => {
  assert.equal(getMarketStatus("600519", at(15, 10, 7)).afterHours, false, "周六");
  assert.equal(getMarketStatus("00700", at(15, 10)).afterHours, false, "港股无此机制");
});
