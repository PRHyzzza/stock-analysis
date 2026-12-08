/**
 * utils/paperGroups.js 单测
 *
 * 为什么值得锁：分组模型是「每策略独立子账户」的地基。
 * 清空重来的语义、至少保留 1 组、不可变更新、阈值 clamp 写错，
 * 都会让用户的钱在组之间串账或旧账户意外复活。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_GROUP_STRATEGY,
  PAPER_STORE_VERSION,
  addGroup,
  addGroupPoolItems,
  clearGroupPool,
  createGroup,
  createStore,
  findGroupById,
  mergeGroupPoolAutoPicks,
  normalizeAuto,
  normalizeStore,
  normalizeStrategy,
  removeGroup,
  removeGroupPoolItems,
  replaceGroupPool,
  resetGroupAccount,
  resolveActiveGroup,
  setActiveGroup,
  strategyThresholds,
  updateGroupAuto,
  updateGroupStrategy,
} from "../src/utils/paperGroups.js";

test("版本 — 非 v3 文档一律返回 null（不迁移旧账户）", () => {
  assert.equal(PAPER_STORE_VERSION, 3);
  assert.equal(normalizeStore(null), null);
  assert.equal(normalizeStore(undefined), null);
  assert.equal(normalizeStore({ version: 2, cash: 1 }), null);
  assert.equal(normalizeStore({ version: 3, groups: "x" }), null, "非法 groups 也当不认识");
});

test("store — 空输入生成默认单组，活动组与序列号正确", () => {
  const store = createStore({ createdAt: "2026-12-08" });
  assert.equal(store.version, 3);
  assert.equal(store.groups.length, 1);
  assert.equal(store.groups[0].id, "g1");
  assert.equal(store.activeGroupId, "g1");
  assert.equal(store.nextGroupSeq, 2);
  assert.equal(store.groups[0].cash, 100000, "默认资金来自 paperEngine");
  assert.deepEqual(store.groups[0].positions, []);
});

test("store — normalizeStore 修复缺失字段且保留现金/持仓", () => {
  const raw = {
    version: 3,
    activeGroupId: "g2",
    groups: [
      { id: "g1", name: "A" },
      { id: "g2", name: "B", cash: 8888, positions: [{ code: "600519", shares: 100 }] },
    ],
  };
  const store = normalizeStore(raw);
  assert.equal(store.activeGroupId, "g2");
  assert.equal(store.groups.length, 2);
  assert.equal(store.groups[1].cash, 8888);
  assert.equal(store.groups[1].positions.length, 1);
  assert.ok(store.groups[0].strategy && store.groups[0].auto, "缺策略/自动字段要补齐");
  assert.equal(resolveActiveGroup(store).id, "g2");
});

test("store — 活动组非法时回退第一组", () => {
  const store = normalizeStore({ version: 3, activeGroupId: "nope", groups: [{ id: "g1" }] });
  assert.equal(store.activeGroupId, "g1");
  assert.equal(resolveActiveGroup(store).id, "g1");
});

test("分组 — 新增用 g 序列号，删除不可删最后一组", () => {
  let store = createStore({ createdAt: "2026-12-08" });
  store = addGroup(store, { name: "第二组", config: { initialCash: 50000 } });
  assert.equal(store.groups.length, 2);
  assert.equal(store.groups[1].id, "g2");
  assert.equal(store.groups[1].cash, 50000);
  assert.equal(store.nextGroupSeq, 3);

  store = addGroup(store, { name: "第三组" });
  assert.equal(store.groups[2].id, "g3");

  store = setActiveGroup(store, "g2");
  assert.equal(store.activeGroupId, "g2");
  store = removeGroup(store, "g2");
  assert.equal(store.groups.length, 2);
  assert.equal(store.activeGroupId, "g1", "删活动组后回退第一组");

  store = removeGroup(store, "g1");
  store = removeGroup(store, "g3");
  assert.equal(store.groups.length, 1, "至少保留 1 组");
  assert.equal(removeGroup(store, "g1").groups.length, 1);
});

test("分组 — 更新不可变（原 store 不被修改）", () => {
  const base = createStore({ createdAt: "2026-12-08" });
  const next = updateGroupStrategy(base, "g1", { type: "hotSelect" });
  assert.equal(base.groups[0].strategy.type, "score", "原 store 策略不变");
  assert.equal(next.groups[0].strategy.type, "hotSelect");
  assert.notEqual(base, next);

  const auto = updateGroupAuto(base, "g1", { enabled: true, intervalMs: 60000 });
  assert.equal(base.groups[0].auto.enabled, false);
  assert.equal(auto.groups[0].auto.enabled, true);
});

test("策略 — 归一化 clamp 与非法回退", () => {
  const s = normalizeStrategy({
    type: "nope",
    risk: { maxPositions: 999, maxBuysPerDay: -2, minCashReservePct: 200 },
    sizing: { mode: "nope", targetPct: 0, cashPct: 500, maxPositionPct: 5 },
  });
  assert.equal(s.type, "score", "非法 type 回退 score");
  assert.equal(s.risk.maxPositions, 20);
  assert.equal(s.risk.maxBuysPerDay, 1, "越界回退到下限");
  assert.equal(s.risk.minCashReservePct, 90);
  assert.equal(s.sizing.mode, "equalWeight");
  assert.equal(s.sizing.targetPct, 1);
  assert.equal(s.sizing.cashPct, 100);
  assert.equal(s.sizing.maxPositionPct, 5, "单只上限按输入保留");
  assert.equal(s.risk.allowAddToExisting, true, "默认允许加仓");
});

test("策略 — strategyThresholds 双口径统一出口", () => {
  const score = strategyThresholds({ type: "score", scoreConfig: { minScore: 70, maxPicks: 3 } });
  assert.equal(score.minScore, 70);
  assert.equal(score.maxPicks, 3);

  const hot = strategyThresholds({ type: "hotSelect", hotConfig: { minScore: 88, maxCandidates: 4 } });
  assert.equal(hot.minScore, 88);
  assert.equal(hot.maxPicks, 4);
});

test("退出 — 默认止盈 10% / 止损 5% / 持有天数关闭，非法值夹紧", () => {
  const s = normalizeStrategy({});
  assert.equal(s.exit.enabled, true);
  assert.equal(s.exit.takeProfitPct, 10);
  assert.equal(s.exit.stopLossPct, 5);
  assert.equal(s.exit.maxHoldDays, 0, "0 表示不启用持有到期");

  const c = normalizeStrategy({
    exit: { enabled: false, takeProfitPct: -1, stopLossPct: 999, maxHoldDays: 999 },
  });
  assert.equal(c.exit.enabled, false);
  assert.equal(c.exit.takeProfitPct, 0, "负值回退到 0（关闭该条）");
  assert.equal(c.exit.stopLossPct, 50, "止损上限 50%");
  assert.equal(c.exit.maxHoldDays, 365);
});

test("自动 — normalizeAuto 默认关闭、间隔夹在 1–30 分钟", () => {
  const off = normalizeAuto();
  assert.equal(off.enabled, false);
  assert.equal(off.intervalMs, 300000);
  assert.deepEqual(off.buysToday.codes, []);

  const on = normalizeAuto({ enabled: true, intervalMs: 1, buysToday: { date: "2026-12-08", count: 2, codes: ["600519", 3] } });
  assert.equal(on.enabled, true);
  assert.equal(on.intervalMs, 60000, "过小间隔夹到 1 分钟");
  assert.equal(on.buysToday.count, 2);
  assert.deepEqual(on.buysToday.codes, ["600519"], "非字符串代码剔除");
});

test("自选池 — 追加去重、非法代码过滤、覆盖与清空", () => {
  let store = createStore({ createdAt: "2026-12-08" });
  store = addGroup(store, { name: "第二组" });
  const r1 = addGroupPoolItems(store, "g1", [
    { code: "600519", name: "贵州茅台" },
    { code: "600519", name: "重复" },
    { code: "00700", name: "港股不入池" },
  ]);
  store = r1.store;
  assert.equal(r1.added.length, 1);
  assert.equal(findGroupById(store, "g1").pool.length, 1);
  assert.equal(findGroupById(store, "g2").pool.length, 0, "只写目标组");

  const r2 = replaceGroupPool(store, "g1", [{ code: "000001", name: "平安" }, { code: "bad" }]);
  store = r2.store;
  assert.equal(r2.total, 1);
  assert.equal(r2.dropped, 1);
  assert.equal(findGroupById(store, "g1").pool[0].code, "000001");

  const r3 = removeGroupPoolItems(store, "g1", ["000001", "999999"]);
  store = r3.store;
  assert.equal(r3.removed, 1);
  assert.equal(findGroupById(store, "g1").pool.length, 0);

  store = addGroupPoolItems(store, "g1", { code: "600000" }).store;
  store = clearGroupPool(store, "g1");
  assert.equal(findGroupById(store, "g1").pool.length, 0);
});

test("重置 — 保留组与自选池，清空账户", () => {
  let store = createStore({ createdAt: "2026-12-08" });
  store = addGroup(store, { name: "第二组" });
  store = addGroupPoolItems(store, "g1", { code: "600519" }).store;
  const g = findGroupById(store, "g1");
  const dirty = {
    ...store,
    groups: store.groups.map((x) =>
      x.id === "g1" ? { ...x, cash: 1, positions: [{ code: "600519", shares: 100 }], trades: [{ side: "buy" }], nav: [{ date: "2026-12-08" }] } : x
    ),
  };
  const reset = resetGroupAccount(dirty, "g1");
  const g2 = findGroupById(reset, "g1");
  assert.equal(g2.cash, g.config.initialCash, "现金回到初始资金");
  assert.deepEqual(g2.positions, []);
  assert.deepEqual(g2.trades, []);
  assert.deepEqual(g2.nav, []);
  assert.equal(g2.pool[0].code, "600519", "自选池保留");
  assert.equal(findGroupById(reset, "g2").name, "第二组", "其他组不受影响");
});

test("默认策略 — 导出对象完整且可归一化", () => {
  assert.equal(DEFAULT_GROUP_STRATEGY.type, "score");
  const g = createGroup({ id: "g1" });
  assert.equal(g.strategy.type, "score");
  assert.equal(g.strategy.risk.allowAddToExisting, true);
  assert.equal(g.auto.enabled, false);
});

test("问财 — 默认开启、按打分口径取默认语句、参数夹紧", () => {
  const score = normalizeStrategy({ type: "score" });
  assert.equal(score.screener.enabled, true, "默认不靠人工加池");
  assert.match(score.screener.question, /^非ST/, "score 口径问财语句");
  assert.equal(score.screener.perpage, 100);
  assert.equal(score.screener.refreshMs, 30 * 60 * 1000);

  const hot = normalizeStrategy({ type: "hotSelect" });
  assert.match(hot.screener.question, /量比/, "hotSelect 口径问财语句");

  const custom = normalizeStrategy({
    screener: { enabled: false, question: "自定义语句", perpage: 999, refreshMs: 1 },
  });
  assert.equal(custom.screener.enabled, false);
  assert.equal(custom.screener.question, "自定义语句");
  assert.equal(custom.screener.perpage, 100, "perpage 上限 100");
  assert.equal(custom.screener.refreshMs, 5 * 60 * 1000, "刷新间隔下限 5 分钟");
});

test("问财 — 自动候选只替换 iwencai 条目，人工条目保留", () => {
  let store = createStore({ createdAt: "2026-12-08" });
  store = addGroupPoolItems(store, "g1", [{ code: "600519", name: "人工" }]).store;
  const r = mergeGroupPoolAutoPicks(store, "g1", [
    { code: "000001", name: "自动1" },
    { code: "600000", name: "自动2" },
    { code: "bad" },
  ]);
  store = r.store;
  assert.equal(r.picks, 2, "非法代码剔除");
  assert.equal(r.dropped, 1);
  const pool = findGroupById(store, "g1").pool;
  assert.deepEqual(pool.map((p) => p.code), ["600519", "000001", "600000"]);
  assert.equal(pool[0].source, "manual", "人工条目保留");
  assert.equal(pool[1].source, "iwencai");

  // 下一轮只给 1 只：旧的两只 iwencai 被替换，人工条目仍在
  store = mergeGroupPoolAutoPicks(store, "g1", [{ code: "300750", name: "自动3" }]).store;
  assert.deepEqual(findGroupById(store, "g1").pool.map((p) => p.code), ["600519", "300750"]);
});