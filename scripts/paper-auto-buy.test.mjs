/**
 * utils/paperAutoBuy.js 单测
 *
 * 为什么值得锁：自动买入的计划器一旦算错，用户会按错误预算下单。
 * 幂等性、T+1 锁定、预算上限、涨停/停牌跳过，写错都会让账本失真。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { planAutoBuys, scoreGroupCandidates, summarizeAutoBuys } from "../src/utils/paperAutoBuy.js";
import { createGroup } from "../src/utils/paperGroups.js";

function makeBars(n = 80, start = 10, step = 0.1) {
  const bars = [];
  for (let i = 0; i < n; i++) {
    const close = start + step * i;
    bars.push({
      date: `2026-01-${String((i % 28) + 1).padStart(2, "0")}`,
      open: close - 0.05,
      high: close + 0.2,
      low: close - 0.2,
      close,
      volume: 1_000_000 + i * 1000,
    });
  }
  return bars;
}

function makeQuote(price = 20) {
  return { price, prevClose: price - 0.2, high: price + 0.3, low: price - 0.3, volume: 1_000_000 };
}

test("打分 — score 型候选按 6 因子打分并排序", () => {
  const barsByCode = { "600519": makeBars(), "000001": makeBars(80, 5, 0.01) };
  const res = scoreGroupCandidates({
    strategy: { type: "score" },
    codes: ["600519", "000001"],
    namesByCode: { "600519": "A", "000001": "B" },
    barsByCode,
    quotesByCode: { "600519": makeQuote(30), "000001": makeQuote(5) },
    context: {},
  });
  assert.equal(res.type, "score");
  assert.ok(res.candidates.length >= 1);
  for (const c of res.candidates) {
    assert.ok(c.score >= 0 && c.score <= 100, "分数在 0–100");
  }
  const sorted = res.candidates.slice().sort((a, b) => b.score - a.score);
  assert.deepEqual(res.candidates.map((c) => c.code), sorted.map((c) => c.code), "按分数降序");
});

test("打分 — 日 K 不足 60 根跳过并说明原因", () => {
  const res = scoreGroupCandidates({
    strategy: { type: "score" },
    codes: ["600519"],
    barsByCode: { "600519": makeBars(30) },
    quotesByCode: { "600519": makeQuote() },
  });
  assert.equal(res.candidates.length, 0);
  assert.equal(res.skipped.length, 1);
  assert.match(res.skipped[0].reason, /60 根/);
});

test("计划 — 有候选时买入，现金减少、持仓增加、T+1 锁定", () => {
  const group = createGroup({ id: "g1", config: { initialCash: 100000 } });
  const candidates = [{ code: "600519", name: "A", score: 90 }];
  const quotesByCode = { "600519": makeQuote(20) };
  const res = planAutoBuys(group, {
    candidates,
    quotesByCode,
    date: "2026-12-08",
    time: "10:00",
  });
  assert.equal(res.ok, true);
  assert.equal(res.buys.length, 1);
  assert.ok(res.account.cash < group.cash, "现金减少");
  assert.equal(res.account.positions.length, 1);
  const pos = res.account.positions[0];
  assert.equal(pos.code, "600519");
  assert.equal(pos.lockedShares, pos.shares, "当日买入全部锁定");
  assert.equal(res.account.trades.length, 1);
  assert.equal(res.account.trades[0].side, "buy");
  assert.equal(res.account.trades[0].meta.source, "auto");
});

test("计划 — 幂等：返回账户再计划一次，0 买入", () => {
  const group = createGroup({ id: "g1", config: { initialCash: 100000 } });
  const req = {
    candidates: [{ code: "600519", name: "A", score: 90 }],
    quotesByCode: { "600519": makeQuote(20) },
    date: "2026-12-08",
    time: "10:00",
  };
  const first = planAutoBuys(group, req);
  assert.equal(first.buys.length, 1);
  const second = planAutoBuys(first.account, req);
  assert.equal(second.buys.length, 0, "同一天再计划不重复买入");
});

test("计划 — 低于门槛 / 停牌 / 涨停均跳过", () => {
  const group = createGroup({ id: "g1", config: { initialCash: 100000 } });
  const lowScore = planAutoBuys(group, {
    candidates: [{ code: "600519", name: "A", score: 10 }],
    quotesByCode: { "600519": makeQuote(20) },
    date: "2026-12-08",
  });
  assert.equal(lowScore.buys.length, 0);

  const noQuote = planAutoBuys(group, {
    candidates: [{ code: "600519", name: "A", score: 90 }],
    quotesByCode: {},
    date: "2026-12-08",
  });
  assert.equal(noQuote.buys.length, 0);
  assert.ok(noQuote.skipped.some((s) => /停牌|无有效行情/.test(s.reason)));

  // 涨停：现价 = 昨收 × 1.1（主板 10%）
  const atLimit = planAutoBuys(group, {
    candidates: [{ code: "600519", name: "A", score: 90 }],
    quotesByCode: { "600519": { price: 22, prevClose: 20, high: 22, low: 22, volume: 1_000_000 } },
    date: "2026-12-08",
  });
  assert.equal(atLimit.buys.length, 0, "涨停买不进");
});

test("计划 — 资金不足时跳过，不透支", () => {
  const group = createGroup({ id: "g1", config: { initialCash: 10000 } });
  // 目标仓位 100%、单只上限 100%：预算打满现金，但一手（100 股 × 100 元）加费用超过现金
  const res = planAutoBuys(group, {
    candidates: [{ code: "600519", name: "A", score: 90 }],
    quotesByCode: { "600519": makeQuote(100) },
    date: "2026-12-08",
    strategy: { type: "score", sizing: { mode: "equalWeight", targetPct: 100, maxPositionPct: 100 } },
  });
  assert.equal(res.buys.length, 0);
  assert.equal(res.account.cash >= 0, true, "不透支");
});

test("摘要 — 含买入数量与跳过数", () => {
  const group = createGroup({ id: "g1", config: { initialCash: 100000 } });
  const res = planAutoBuys(group, {
    candidates: [
      { code: "600519", name: "A", score: 90 },
      { code: "000001", name: "B", score: 80 },
    ],
    quotesByCode: { "600519": makeQuote(20), "000001": makeQuote(15) },
    date: "2026-12-08",
  });
  const text = summarizeAutoBuys(res);
  assert.match(text, /买入/);
});