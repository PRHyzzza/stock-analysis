import test from "node:test";
import assert from "node:assert/strict";
import {
  extractSnapshotDate,
  intersectMomentumResults,
  analyzeMomentumHistory,
  analyzeMaSignal,
  analyzeMaCross,
  analyzeMacdCross,
  analyzeRsiRebound,
  analyzeKdjCross,
  normalizeMomentumRow,
  historySnapshot,
  latestHistorySnapshot,
  momentumQuestion,
  buildMomentumAiPrompt,
} from "../src/utils/momentumPool.js";

test("extractSnapshotDate picks latest end date from column keys", () => {
  const cols = [
    { key: "区间涨跌幅:前复权[20261009-20261217]" },
    { key: "总股本[20261217]" },
    { key: "区间涨跌幅:前复权[20251208-20261216]" },
  ];
  assert.equal(extractSnapshotDate(cols), "2026-12-17");
  assert.equal(extractSnapshotDate([{ key: "最新价" }]), "");
  assert.equal(extractSnapshotDate(null), "");
});

test("intersectMomentumResults keeps common codes and normalizes row fields", () => {
  const mk = (code, name, industry) => ({
    code,
    股票简称: name,
    所属同花顺一级行业: industry,
    最新价: "10.5",
    最新涨跌幅: "1.25",
  });
  const a = [mk("600519", "贵州茅台", "食品饮料"), mk("000001", "平安银行", "银行")];
  const b = [mk("600519", "贵州茅台", "食品饮料"), mk("300750", "宁德时代", "电力设备")];
  const c = [mk("600519", "贵州茅台", "食品饮料"), mk("300750", "宁德时代", "电力设备")];
  const out = intersectMomentumResults([a, b, c]);
  assert.equal(out.length, 1);
  assert.equal(out[0].code, "600519");
  assert.equal(out[0].name, "贵州茅台");
  assert.equal(out[0].industry, "食品饮料");
  assert.equal(out[0].price, 10.5);
  assert.equal(out[0].changePct, 1.25);
});

test("intersectMomentumResults accepts suffixed code and splits full industry", () => {
  const row = {
    股票代码: "002086.SZ",
    股票简称: "东方海洋",
    所属同花顺行业: "农林牧渔-农产品加工-其他农产品加工",
  };
  const out = intersectMomentumResults([[row], [row], [row]]);
  assert.equal(out[0].code, "002086");
  assert.equal(out[0].industry, "农林牧渔");
});

test("analyzeMomentumHistory computes new/exited, streak and industry deltas", () => {
  const hist = [
    { date: "2026-12-15", code: "600519", name: "贵州茅台", industry: "食品饮料" },
    { date: "2026-12-15", code: "000001", name: "平安银行", industry: "银行" },
    { date: "2026-12-16", code: "600519", name: "贵州茅台", industry: "食品饮料" },
    { date: "2026-12-16", code: "000001", name: "平安银行", industry: "银行" },
    { date: "2026-12-17", code: "600519", name: "贵州茅台", industry: "食品饮料" },
    { date: "2026-12-17", code: "300750", name: "宁德时代", industry: "电力设备" },
  ];
  const today = [
    { code: "600519", name: "贵州茅台", industry: "食品饮料", price: 1500, changePct: 1 },
    { code: "300750", name: "宁德时代", industry: "电力设备", price: 200, changePct: 2 },
  ];
  const view = analyzeMomentumHistory(today, hist, "2026-12-17");
  assert.equal(view.latestDate, "2026-12-17");
  assert.equal(view.prevDate, "2026-12-16");
  assert.equal(view.hasPrev, true);
  assert.equal(view.todayCount, 2);
  assert.equal(view.newCount, 1);
  assert.equal(view.exitCount, 1);
  assert.equal(view.stocks.find((s) => s.code === "600519").inDays, 3);
  assert.equal(view.stocks.find((s) => s.code === "300750").inDays, 1);
  assert.equal(view.stocks.find((s) => s.code === "300750").isNew, true);
  assert.equal(view.exitedStocks.length, 1);
  assert.equal(view.exitedStocks[0].code, "000001");
  assert.equal(view.exitedStocks[0].inDays, 2);
  const food = view.industryStats.find((i) => i.industry === "食品饮料");
  assert.deepEqual(
    { today: food.todayCount, prev: food.prevCount, delta: food.delta },
    { today: 1, prev: 1, delta: 0 }
  );
  const bank = view.industryStats.find((i) => i.industry === "银行");
  assert.deepEqual(
    { today: bank.todayCount, prev: bank.prevCount, delta: bank.delta },
    { today: 0, prev: 1, delta: -1 }
  );
  assert.equal(bank.exitCount, 1);
  assert.equal(bank.streakDays, -1);
  assert.deepEqual(bank.trend5, [1, 1, 0]);
  const power = view.industryStats.find((i) => i.industry === "电力设备");
  assert.equal(power.newCount, 1);
  assert.equal(power.streakDays, 1);
  assert.deepEqual(power.trend5, [0, 0, 1]);
  assert.equal(view.concentration.top3Pct, 100);
  assert.equal(view.concentration.top1Pct, 50);
});

test("industry stats track multi-day streak, flows and concentration", () => {
  const mkHistory = (date, rows) =>
    rows.map(([code, industry]) => ({ date, code, name: code, industry }));
  const hist = [
    ...mkHistory("2026-12-14", [["000001", "银行"], ["000002", "计算机"]]),
    ...mkHistory("2026-12-15", [
      ["000001", "银行"],
      ["000002", "计算机"],
      ["000003", "计算机"],
    ]),
    ...mkHistory("2026-12-16", [
      ["000001", "银行"],
      ["000002", "计算机"],
      ["000003", "计算机"],
      ["000004", "计算机"],
    ]),
    ...mkHistory("2026-12-17", [
      ["000001", "银行"],
      ["000002", "计算机"],
      ["000003", "计算机"],
      ["000004", "计算机"],
      ["000005", "计算机"],
      ["000006", "食品饮料"],
    ]),
  ];
  const today = hist.filter((r) => r.date === "2026-12-17");
  const view = analyzeMomentumHistory(today, hist, "2026-12-17");
  const tech = view.industryStats.find((i) => i.industry === "计算机");
  assert.equal(tech.todayCount, 4);
  assert.equal(tech.prevCount, 3);
  assert.equal(tech.newCount, 1);
  assert.equal(tech.exitCount, 0);
  assert.equal(tech.streakDays, 3);
  assert.deepEqual(tech.trend5, [1, 2, 3, 4]);
  const food = view.industryStats.find((i) => i.industry === "食品饮料");
  assert.equal(food.newCount, 1);
  assert.equal(food.streakDays, 1);
  assert.equal(view.concentration.topIndustry, "计算机");
  assert.equal(view.concentration.top1Pct, 67);
  assert.equal(view.concentration.top3Pct, 100);
  const bank = view.industryStats.find((i) => i.industry === "银行");
  assert.equal(bank.streakDays, 0);
});

test("analyzeMomentumHistory handles first snapshot without yesterday", () => {
  const hist = [{ date: "2026-12-17", code: "600519", name: "贵州茅台", industry: "食品饮料" }];
  const today = [{ code: "600519", name: "贵州茅台", industry: "食品饮料", price: null, changePct: null }];
  const view = analyzeMomentumHistory(today, hist, "2026-12-17");
  assert.equal(view.hasPrev, false);
  assert.equal(view.newCount, 0);
  assert.equal(view.exitCount, 0);
  assert.equal(view.stocks[0].inDays, 1);
  assert.equal(view.industryStats[0].delta, null);
});

test("latestHistorySnapshot returns latest date rows and tolerates empty history", () => {
  const hist = [
    { date: "2026-12-16", code: "000001", name: "平安银行", industry: "银行" },
    { date: "2026-12-17", code: "600519", name: "贵州茅台", industry: "食品饮料" },
  ];
  const snap = latestHistorySnapshot(hist);
  assert.equal(snap.date, "2026-12-17");
  assert.equal(snap.rows.length, 1);
  assert.equal(snap.rows[0].code, "600519");
  assert.deepEqual(latestHistorySnapshot([]), { date: "", rows: [] });
});

test("historySnapshot returns rows for a chosen past date", () => {
  const hist = [
    { date: "2026-12-16", code: "000001", name: "平安银行", industry: "银行" },
    { date: "2026-12-17", code: "600519", name: "贵州茅台", industry: "食品饮料" },
  ];
  const snap = historySnapshot(hist, "2026-12-16");
  assert.equal(snap.date, "2026-12-16");
  assert.deepEqual(snap.rows.map((r) => r.code), ["000001"]);
  assert.deepEqual(historySnapshot(hist, "2026-12-15"), { date: "2026-12-15", rows: [] });
});

test("analyzeMomentumHistory ignores snapshots after the selected date", () => {
  const hist = [
    { date: "2026-12-16", code: "000001", name: "平安银行", industry: "银行" },
    { date: "2026-12-17", code: "000001", name: "平安银行", industry: "银行" },
    { date: "2026-12-17", code: "600519", name: "贵州茅台", industry: "食品饮料" },
    { date: "2026-12-18", code: "600519", name: "贵州茅台", industry: "食品饮料" },
  ];
  const snap = historySnapshot(hist, "2026-12-17");
  const view = analyzeMomentumHistory(snap.rows, hist, snap.date);
  assert.equal(view.latestDate, "2026-12-17");
  assert.equal(view.prevDate, "2026-12-16");
  assert.equal(view.todayCount, 2);
  assert.equal(view.newCount, 1);
  assert.equal(view.exitCount, 0);
  assert.equal(view.historyCounts.length, 3);
  const food = view.industryStats.find((i) => i.industry === "食品饮料");
  assert.deepEqual(food.trend5, [0, 1]);
});

test("momentumQuestion appends industry and MA columns", () => {
  const q = momentumQuestion("过去50日涨幅排名前10%");
  assert.match(q, /所属同花顺一级行业/);
  assert.match(q, /5日均线/);
  assert.match(q, /10日均线/);
  assert.match(q, /最低价/);
  assert.match(q, /K值/);
  assert.match(q, /昨日D值/);
});

test("momentumQuestion distributes extra columns by condition index", () => {
  const q0 = momentumQuestion("过去250日涨幅排名前10%", 0);
  const q1 = momentumQuestion("过去120日涨幅排名前10%", 1);
  const q2 = momentumQuestion("过去50日涨幅排名前10%", 2);
  assert.match(q0, /量比/);
  assert.match(q0, /换手率/);
  assert.match(q0, /流通市值/);
  assert.match(q1, /昨日5日均线/);
  assert.match(q1, /今日6日RSI/);
  assert.match(q2, /今日DIF值/);
  assert.match(q2, /昨日DEA值/);
});

test("analyzeMaSignal detects pullback while above MA5/MA10", () => {
  const sig = analyzeMaSignal({ price: 10.5, ma5: 10.2, ma10: 10.0, low: 10.15 });
  assert.equal(sig.kind, "pullback");
  assert.equal(sig.line, 5);
  assert.equal(sig.label, "回踩5日");
  const deep = analyzeMaSignal({ price: 10.5, ma5: 10.2, ma10: 10.0, low: 9.95 });
  assert.equal(deep.label, "回踩10日");
  assert.equal(analyzeMaSignal({ price: 9.9, ma5: 10.2, ma10: 10.0, low: 9.8 }), null);
});

test("analyzeMaSignal detects near-line and picks closer line", () => {
  const near5 = analyzeMaSignal({ price: 10.2, ma5: 10.0, ma10: 9.5, low: 10.05 });
  assert.equal(near5.kind, "near");
  assert.equal(near5.line, 5);
  assert.equal(near5.label, "贴近5日");
  const nearBoth = analyzeMaSignal({ price: 10.2, ma5: 10.0, ma10: 10.1, low: 10.15 });
  assert.equal(nearBoth.line, 10);
  assert.equal(nearBoth.label, "贴近10日");
  const far = analyzeMaSignal({ price: 10.5, ma5: 10.0, ma10: 9.5, low: 10.3 });
  assert.equal(far.kind, "");
  assert.equal(far.label, "");
});

test("analyzeKdjCross detects K crossing above D", () => {
  assert.equal(analyzeKdjCross({ k: 30, d: 25, prevK: 20, prevD: 22 }).goldenCross, true);
  assert.equal(analyzeKdjCross({ k: 30, d: 25, prevK: 26, prevD: 22 }).goldenCross, false);
  assert.equal(analyzeKdjCross({ k: 20, d: 25, prevK: 22, prevD: 22 }).goldenCross, false);
  assert.equal(analyzeKdjCross({ k: null, d: 25, prevK: 22, prevD: 22 }), null);
});

test("normalizeMomentumRow parses dated MA/low/KDJ columns and builds signals", () => {
  const row = normalizeMomentumRow({
    股票代码: "002086.SZ",
    股票简称: "东方海洋",
    所属同花顺一级行业: "农林牧渔",
    最新价: "10.5",
    最新涨跌幅: "2.1",
    "5日均线[20261218]": "10.2",
    "10日均线[20261218]": "10.0",
    "最低价:不复权[20261218]": "10.1",
    "kdj(k值)[20261218]": "30",
    "kdj(d值)[20261218]": "25",
    "kdj(k值)[20261217]": "20",
    "kdj(d值)[20261217]": "22",
  });
  assert.equal(row.price, 10.5);
  assert.equal(row.maSignal.label, "回踩5日");
  assert.equal(row.kdjSignal.goldenCross, true);
  assert.equal(row.kdjSignal.prevK, 20);
});

test("analyzeMaCross detects MA5 crossing above MA10", () => {
  assert.equal(analyzeMaCross({ ma5: 10.2, ma10: 10, prevMa5: 10.05, prevMa10: 10.1 }).goldenCross, true);
  assert.equal(analyzeMaCross({ ma5: 10.2, ma10: 10, prevMa5: 10.2, prevMa10: 10.1 }).goldenCross, false);
  assert.equal(analyzeMaCross({ ma5: 9.9, ma10: 10, prevMa5: 9.8, prevMa10: 10 }).goldenCross, false);
  assert.equal(analyzeMaCross({ ma5: 10, ma10: null, prevMa5: 9.8, prevMa10: 10 }), null);
});

test("analyzeMacdCross detects golden cross and water-above cross", () => {
  const water = analyzeMacdCross({ diff: 0.2, dea: 0.1, prevDiff: 0.05, prevDea: 0.08 });
  assert.equal(water.goldenCross, true);
  assert.equal(water.waterAbove, true);
  assert.equal(water.waterGoldenCross, true);
  const below = analyzeMacdCross({ diff: -0.1, dea: -0.2, prevDiff: -0.3, prevDea: -0.25 });
  assert.equal(below.goldenCross, true);
  assert.equal(below.waterAbove, false);
  assert.equal(below.waterGoldenCross, false);
  assert.equal(analyzeMacdCross({ diff: 0.1, dea: 0.2, prevDiff: 0.05, prevDea: 0.2 }).goldenCross, false);
  assert.equal(analyzeMacdCross({ diff: null, dea: 0.2, prevDiff: 0.05, prevDea: 0.2 }), null);
});

test("analyzeRsiRebound detects oversold recovery and mid-zone rise", () => {
  assert.equal(analyzeRsiRebound({ rsi: 32, prevRsi: 28 }).rebound, true);
  assert.equal(analyzeRsiRebound({ rsi: 44, prevRsi: 40 }).rebound, true);
  assert.equal(analyzeRsiRebound({ rsi: 28, prevRsi: 25 }).rebound, false);
  assert.equal(analyzeRsiRebound({ rsi: 55, prevRsi: 48 }).rebound, false);
  assert.equal(analyzeRsiRebound({ rsi: null, prevRsi: 28 }), null);
});

test("normalizeMomentumRow computes volume, MACD, MA-cross and RSI signals", () => {
  const row = normalizeMomentumRow({
    股票代码: "002086.SZ",
    股票简称: "东方海洋",
    所属同花顺一级行业: "农林牧渔",
    最新价: "10.5",
    最新涨跌幅: "2.1",
    "5日均线[20261218]": "10.2",
    "5日均线[20261217]": "10.05",
    "10日均线[20261218]": "10.0",
    "10日均线[20261217]": "10.1",
    "最低价:不复权[20261218]": "10.15",
    "量比[20261218]": "0.75",
    "换手率[20261218]": "8.5",
    "macd(diff值)[20261218]": "0.12",
    "macd(dea值)[20261218]": "0.08",
    "macd(diff值)[20261217]": "-0.05",
    "macd(dea值)[20261217]": "0.02",
    "rsi(rsi6值)[20261218]": "35",
    "rsi(rsi6值)[20261217]": "25",
  });
  assert.equal(row.prevMa5, 10.05);
  assert.equal(row.shrinkPullback, true);
  assert.equal(row.volumeBreakout, false);
  assert.equal(row.volumeActive, false);
  assert.equal(row.maCrossSignal.goldenCross, true);
  assert.equal(row.macdSignal.goldenCross, true);
  assert.equal(row.macdSignal.waterAbove, true);
  assert.equal(row.rsiSignal.rebound, true);

  const active = normalizeMomentumRow({
    股票代码: "000001.SZ",
    股票简称: "平安银行",
    所属同花顺一级行业: "银行",
    最新价: "10.5",
    最新涨跌幅: "3",
    "5日均线[20261218]": "10.0",
    "10日均线[20261218]": "9.8",
    "最低价:不复权[20261218]": "10.2",
    "量比[20261218]": "1.8",
    "换手率[20261218]": "6",
    "a股市值(不含限售股)[20261218]": "12345000000",
  });
  assert.equal(active.volumeBreakout, true);
  assert.equal(active.volumeActive, true);
  assert.equal(active.shrinkPullback, false);
  assert.equal(active.floatMarketCap, 12345000000);
});

test("intersectMomentumResults merges extra columns across condition responses", () => {
  const base = [
    {
      股票代码: "000001.SZ",
      股票简称: "平安银行",
      所属同花顺一级行业: "银行",
      最新价: "10.5",
      最新涨跌幅: "2",
      "5日均线[20261218]": "10.2",
      "10日均线[20261218]": "10.0",
      "最低价:不复权[20261218]": "10.1",
    },
  ];
  const extra0 = [{ 股票代码: "000001", 量比: "0.7", 换手率: "5" }];
  const extra1 = [
    {
      股票代码: "000001",
      "5日均线[20261217]": "10.05",
      "10日均线[20261217]": "10.1",
      "rsi(rsi6值)[20261218]": "32",
      "rsi(rsi6值)[20261217]": "28",
    },
  ];
  const extra2 = [
    {
      股票代码: "000001",
      "macd(diff值)[20261218]": "0.2",
      "macd(dea值)[20261218]": "0.1",
      "macd(diff值)[20261217]": "0.05",
      "macd(dea值)[20261217]": "0.08",
    },
  ];
  const out = intersectMomentumResults([base, extra0, extra1, extra2]);
  assert.equal(out.length, 1);
  assert.equal(out[0].shrinkPullback, true);
  assert.equal(out[0].maCrossSignal.goldenCross, true);
  assert.equal(out[0].macdSignal.goldenCross, true);
  assert.equal(out[0].rsiSignal.rebound, true);
});

test("buildMomentumAiPrompt includes candidates, signals, industry stats and 5-pick instruction", () => {
  const prompt = buildMomentumAiPrompt({
    date: "2026-12-18",
    prevDate: "2026-12-17",
    poolTotal: 2,
    filters: "技术=KDJ金叉",
    stocks: [
      {
        code: "000001",
        name: "平安银行",
        industry: "银行",
        inDays: 3,
        isNew: true,
        price: 10.5,
        changePct: 2.1,
        volumeRatio: 1.2,
        turnover: 5.5,
        floatMarketCap: 12345000000,
        ma5: 10.2,
        ma10: 10.0,
        prevMa5: 10.05,
        prevMa10: 10.1,
        maSignal: { label: "回踩5日", kind: "pullback" },
        kdjSignal: { k: 30, d: 25, prevK: 20, prevD: 22, goldenCross: true },
        macdSignal: {
          diff: 0.12,
          dea: 0.08,
          prevDiff: -0.05,
          prevDea: 0.02,
          goldenCross: true,
          waterAbove: true,
        },
        maCrossSignal: { goldenCross: true },
        rsiSignal: { rsi: 35, prevRsi: 25, rebound: true },
        shrinkPullback: true,
        volumeBreakout: false,
      },
      {
        code: "600519",
        name: "贵州茅台",
        industry: "食品饮料",
        inDays: 1,
        price: null,
        changePct: null,
      },
    ],
    industryStats: [
      {
        industry: "银行",
        todayCount: 1,
        prevCount: 0,
        delta: 1,
        newCount: 1,
        exitCount: 0,
        streakDays: 1,
        trend5: [0, 1],
        trend10: [0, 0, 1],
      },
    ],
    concentration: { topIndustry: "银行", top1Pct: 50, top3Pct: 100 },
  });
  assert.match(prompt, /当前筛选：技术=KDJ金叉；候选 2 只（全池 2 只）/);
  assert.match(prompt, /000001 \| 平安银行 \| 银行 \| 123\.5 \| 3 \| 新进 \| 10\.50 \| 2\.10/);
  for (const sig of ["回踩5日", "缩量回踩", "KDJ金叉", "MACD水上金叉", "MA5/10金叉", "RSI6回升"]) {
    assert.match(prompt, new RegExp(sig));
  }
  assert.match(prompt, /银行 \| 1 \| 0 \| \+1 \| 1 \| 0 \| 连增1日 \| 0→1 \| 0→0→1/);
  assert.match(prompt, /600519 \| 贵州茅台 \| 食品饮料 \| -- \| 1 \| 在榜 \| --/);
  assert.match(prompt, /短期（约 1~5 个交易日）弹性/);
  assert.match(prompt, /选出 \*\*5 只\*\*/);
  assert.match(prompt, /render_stock_picks/);
});
