/**
 * utils/hotSelect.js 单测
 *
 * 为什么值得锁：这套分是「热榜里挑几只进自选」的唯一依据。它一旦偏了
 * （比如缺资金流却仍给高分、把 ST 放进来、或门槛判断被加成绕过），
 * 用户会以「看起来很合理」的方式收到一批根本不该看的票，且不会有任何报错。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_HOT_SELECT_CONFIG,
  HOT_SELECT_FACTORS,
  describeHotCandidate,
  normalizeHotSelectConfig,
  scoreHotCandidate,
  selectCandidates,
} from "../src/utils/hotSelect.js";

/** 温和上行 + 每 5 日一次小回调（让 RSI 停在健康区而不是顶到 100） */
function trendBars(n = 80, { start = 10, step = 0.008, dip = 0.005 } = {}) {
  const out = [];
  let price = start;
  const day0 = Date.UTC(2026, 0, 1);
  for (let i = 0; i < n; i++) {
    const d = new Date(day0);
    d.setUTCDate(d.getUTCDate() + i);
    const open = price;
    const pct = i % 5 === 4 ? -dip : step;
    price = price * (1 + pct);
    out.push({
      date: d.toISOString().slice(0, 10),
      open,
      high: Math.max(open, price) * 1.004,
      low: Math.min(open, price) * 0.996,
      close: price,
      volume: 10000,
    });
  }
  return out;
}

const quote = (over = {}) => ({
  code: "600519",
  name: "贵州茅台",
  price: 1002,
  open: 985,
  prevClose: 980,
  changePct: 2.24,
  turnoverRate: 6.2,
  floatCap: 120,
  totalCap: 210,
  volumeRatio: 1.8,
  ...over,
});

const hot = (over = {}) => ({ code: "600519", name: "贵州茅台", order: 3, hot_rank_chg: 5, ...over });

const money = { mainNetInflow: 8600, mainNetPct: 8.2 };

const intraday = {
  items: Array.from({ length: 60 }, (_, i) => ({ time: `10:${String(i % 60).padStart(2, "0")}`, price: 1002, vwap: 998 })),
};

test("全因子命中给出高分，且不把缺失项算成 0 分", () => {
  const res = scoreHotCandidate({
    code: "600519", name: "贵州茅台", hot: hot(), quote: quote(), bars: trendBars(), money, intraday,
  });
  assert.equal(res.enough, true);
  assert.ok(res.score >= 90, `score=${res.score}`);
  assert.ok(res.reasons.length >= 6);
  const ids = res.parts.map((p) => p.id);
  for (const id of ["maTrend", "macd", "volumeRatio", "moneyFlow", "moneyFlowPct", "turnover", "floatCap", "vwap", "hotRankUp", "change"]) {
    assert.ok(ids.includes(id), `缺少因子 ${id}：${ids.join(",")}`);
  }
  assert.deepEqual(res.missing, []);
  assert.equal(res.baseScore, res.parts.reduce((s, p) => s + p.score, 0));
});

test("缺行情/资金流/分时：分数下降并逐项记入 missing，而不是补 0 分假值", () => {
  const full = scoreHotCandidate({ code: "600519", name: "贵州茅台", hot: hot(), quote: quote(), bars: trendBars(), money, intraday });
  const bare = scoreHotCandidate({ code: "600519", name: "贵州茅台", hot: hot(), bars: trendBars() });
  assert.ok(bare.score < full.score);
  for (const m of ["量比", "资金流", "分时均价", "换手率", "流通市值", "当日涨幅"]) {
    assert.ok(bare.missing.includes(m), `missing 缺 ${m}：${bare.missing.join(",")}`);
  }
  assert.ok(bare.notes.length === 0);
});

test("日 K 不足 minBars 直接判数据不足", () => {
  const res = scoreHotCandidate({ code: "600519", bars: trendBars(20), quote: quote() });
  assert.equal(res.enough, false);
  assert.equal(res.score, 0);
  assert.match(res.missing[0], /日K不足/);
});

test("缺失因子不被当成达标：无资金流时 moneyFlow 因子不出现", () => {
  const res = scoreHotCandidate({ code: "600519", hot: hot(), quote: quote(), bars: trendBars(), intraday });
  assert.ok(!res.parts.some((p) => p.id === "moneyFlow"));
  assert.ok(!res.parts.some((p) => p.id === "moneyFlowPct"));
  assert.ok(res.missing.includes("资金流"));
});

test("题材加成先加、情绪系数后乘（与 paperScore 顺序一致）", () => {
  const base = scoreHotCandidate({ code: "600519", hot: hot(), quote: quote(), bars: trendBars(), money, intraday });
  const boosted = scoreHotCandidate({
    code: "600519", hot: hot(), quote: quote(), bars: trendBars(), money, intraday,
    context: { sectorBoost: 4, sentimentFactor: 1.1 },
  });
  const expected = Math.round(((base.baseScore + 4) * 1.1) * 10) / 10;
  assert.equal(boosted.score, Math.max(0, Math.min(200, expected)));
});

test("RSI 落在 40–70 才给分，单边暴涨不给", () => {
  const up = trendBars(80, { step: 0.02, dip: 0.0 }); // 每日 +2%，RSI 顶到 100
  const chop = [];
  let price = 10;
  for (let i = 0; i < 80; i++) {
    price = i % 2 === 0 ? price * 1.012 : price * 0.99;
    chop.push({ date: `2026-03-${String((i % 28) + 1).padStart(2, "0")}`, open: price, high: price, low: price, close: price, volume: 1000 });
  }
  const hotRes = scoreHotCandidate({ code: "600519", hot: hot(), quote: quote(), bars: up, money });
  const chopRes = scoreHotCandidate({ code: "600519", hot: hot(), quote: quote(), bars: chop, money });
  assert.ok(!hotRes.parts.some((p) => p.id === "rsi"), `RSI=${hotRes.metrics.rsi}`);
  assert.ok(chopRes.metrics.rsi >= 40 && chopRes.metrics.rsi <= 70, `RSI=${chopRes.metrics.rsi}`);
});

test("涨停记忆：近 20 日出现涨停加分，港股不适用并写 note", () => {
  const bars = trendBars(60);
  bars[45] = { ...bars[45], close: bars[44].close * 1.1 };
  const res = scoreHotCandidate({ code: "600519", hot: hot(), quote: quote(), bars });
  assert.equal(res.metrics.limitUp, true);
  assert.ok(res.reasons.some((r) => r.includes("有涨停")));

  const hk = scoreHotCandidate({ code: "00700", hot: hot({ code: "00700" }), quote: quote({ code: "00700" }), bars: trendBars(60) });
  assert.ok(hk.notes.some((n) => n.includes("港股")));
});

test("ST 与非 6 位代码在选股入口被剔除", () => {
  const out = selectCandidates({
    hotList: [
      { code: "600519", name: "*ST茅台", order: 1, hot_rank_chg: 3 },
      { code: "00700", name: "腾讯控股", order: 2, hot_rank_chg: 1 },
      { code: "000001", name: "平安银行", order: 3, hot_rank_chg: 4 },
    ],
    quotes: { "000001": quote({ code: "000001" }) },
    barsByCode: { "000001": trendBars() },
    moneyByCode: { "000001": money },
    intradayByCode: { "000001": intraday },
  });
  const reasons = out.skipped.map((s) => s.reason).join("|");
  assert.match(reasons, /ST 剔除/);
  assert.match(reasons, /非沪深北/);
  assert.equal(out.candidates.length, 1);
  assert.equal(out.candidates[0].code, "000001");
});

test("门槛与 hard filter：低分被跳过、严格过滤拦今开价与近期涨停", () => {
  const low = selectCandidates({
    hotList: [hot()], quotes: { "600519": quote() }, barsByCode: { "600519": trendBars() },
    config: { minScore: 200 },
  });
  assert.equal(low.candidates.length, 0);
  assert.match(low.skipped[0].reason, /门槛 200/);

  const strict = selectCandidates({
    hotList: [hot()],
    quotes: { "600519": quote({ price: 980, open: 990 }) },
    barsByCode: { "600519": trendBars() },
    moneyByCode: { "600519": money },
    intradayByCode: { "600519": intraday },
    config: { strictFilters: true, minScore: 0 },
  });
  assert.equal(strict.candidates.length, 0);
  assert.match(strict.skipped[0].reason, /现价未高于今开/);
});

test("requireHotRankUp 只留名次上升的票", () => {
  const out = selectCandidates({
    hotList: [hot({ code: "600519", hot_rank_chg: -2 }), hot({ code: "000001", name: "平安银行", hot_rank_chg: 6 })],
    quotes: { "600519": quote(), "000001": quote({ code: "000001" }) },
    barsByCode: { "600519": trendBars(), "000001": trendBars() },
    moneyByCode: { "600519": money, "000001": money },
    intradayByCode: { "600519": intraday, "000001": intraday },
    config: { requireHotRankUp: true },
  });
  assert.equal(out.candidates.length, 1);
  assert.equal(out.candidates[0].code, "000001");
  assert.match(out.skipped.map((s) => s.reason).join("|"), /名次未上升/);
});

test("排序与截断：按分数降序，只返回 maxCandidates 只", () => {
  const codes = ["600519", "000001", "300750"];
  const out = selectCandidates({
    hotList: codes.map((code, i) => hot({ code, name: `票${i}`, order: i + 1 })),
    quotes: Object.fromEntries(codes.map((code) => [code, quote({ code })])),
    barsByCode: Object.fromEntries(codes.map((code) => [code, trendBars()])),
    moneyByCode: { "600519": money, "000001": money }, // 300750 无资金流 → 分数最低
    intradayByCode: { "600519": intraday },
    config: { maxCandidates: 2, minScore: 0 },
  });
  assert.equal(out.candidates.length, 2);
  assert.equal(out.candidates[0].code, "600519");
  assert.ok(out.candidates[0].score >= out.candidates[1].score);
  assert.ok(!out.candidates.some((c) => c.code === "300750"));
});

test("参数规整：越界夹取、布尔严格、缺省回落到默认", () => {
  const cfg = normalizeHotSelectConfig({ universeSize: 0, maxCandidates: 99, minScore: -5, vwapAboveRatio: 2, requireHotRankUp: "yes" });
  assert.equal(cfg.universeSize, 1);
  assert.equal(cfg.maxCandidates, 20);
  assert.equal(cfg.minScore, 0);
  assert.equal(cfg.vwapAboveRatio, 1);
  assert.equal(cfg.requireHotRankUp, false);
  assert.equal(cfg.minScore, 0);
  const d = normalizeHotSelectConfig({});
  assert.equal(d.minScore, DEFAULT_HOT_SELECT_CONFIG.minScore);
  assert.equal(d.universeSize, 20);
  assert.ok(HOT_SELECT_FACTORS.some((f) => f.id === "limitUp"));
});

test("describeHotCandidate 输出可读原因并带缺失项", () => {
  const res = scoreHotCandidate({ code: "600519", hot: hot(), quote: quote(), bars: trendBars() });
  const text = describeHotCandidate(res);
  assert.match(text, /分/);
  assert.match(text, /缺：/);
});