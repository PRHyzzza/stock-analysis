/**
 * paperGroups — 模拟盘多分组模型与策略归一化（纯函数，无 Vue / 无 Tauri / 无 localStorage）
 *
 * 定位：
 *   把「一个策略组」建模成一个完整的 paperEngine 账户（config/cash/positions/trades/nav/pool）
 *   外加组元数据（id/name/strategy/auto）。引擎函数直接把 group 当 acct 用，零 fork。
 *
 * 约束：
 *   - 全部导出函数返回新对象，不修改入参（可单测）。
 *   - 不依赖时钟：addGroup 用 nextGroupSeq 生成 g1/g2，便于测试。
 *   - 账户模型 version 仍为 2（paperEngine），外层文档版本为 3（PAPER_STORE_VERSION）。
 */
import { createAccount, normalizeConfig, summarizeAccount } from "./paperEngine.js";
import { DEFAULT_SCORE_CONFIG, normalizeScoreConfig } from "./paperScore.js";
import { DEFAULT_HOT_SELECT_CONFIG, normalizeHotSelectConfig } from "./hotSelect.js";

/** 文档版本：v3 = 多分组 */
export const PAPER_STORE_VERSION = 3;
/** 默认组名 */
export const DEFAULT_GROUP_NAME = "策略组 1";

/** 按打分口径的默认问财选股语句（「非ST + 流动性 + 该策略偏好」） */
export const DEFAULT_SCREENER_QUESTION = Object.freeze({
  score: "非ST，成交额大于1亿，均线多头排列，近20日涨幅为正",
  hotSelect: "非ST，量比大于1，主力净流入为正，今日涨幅小于7%",
});

/** 默认策略（每组可覆盖） */
export const DEFAULT_GROUP_STRATEGY = Object.freeze({
  /** "score" = 6 因子参考分；"hotSelect" = 热榜选股分 */
  type: "score",
  /** 自动候选：问财选股（得分来源，不靠人工加池） */
  screener: {
    enabled: true,
    /** 问财自然语言查询；空则按 type 取默认语句 */
    question: "",
    /** 每页行数（问财上限 100） */
    perpage: 100,
    /** 问财刷新间隔（毫秒）：30 分钟，避免高频触发问财限流 */
    refreshMs: 30 * 60 * 1000,
  },
  /** 6 因子参考分参数 */
  scoreConfig: DEFAULT_SCORE_CONFIG,
  /** 热榜选股分参数 */
  hotConfig: DEFAULT_HOT_SELECT_CONFIG,
  /** 自动卖出规则（0 = 该条不启用；持有天数为自然日） */
  exit: {
    enabled: true,
    takeProfitPct: 10,
    stopLossPct: 5,
    maxHoldDays: 0,
  },
  /** 风险与交易约束 */
  risk: {
    maxPositions: 5,
    maxBuysPerDay: 20,
    oncePerCodePerDay: true,
    /** 已持仓的票是否允许继续加仓（用户确认：允许） */
    allowAddToExisting: true,
    /** 单笔最低金额（元） */
    minOrderAmount: 2000,
    /** 现金保留比例（%） */
    minCashReservePct: 10,
  },
  /** 仓位与预算口径 */
  sizing: {
    /** "equalWeight" = 等权目标；"cashPct" = 现金百分比 */
    mode: "equalWeight",
    /** 单只目标仓位（权益 %） */
    targetPct: 20,
    /** cashPct 模式下每笔用现金的 % */
    cashPct: 25,
    /** 单只持仓上限（权益 %） */
    maxPositionPct: 30,
  },
  /** 情绪与题材加成开关 */
  useSentiment: true,
  useSector: true,
});

/** 自动卖出规则归一化（0 表示该条不启用） */
export function normalizeExit(raw = {}) {
  const src = isPlainObject(raw) ? raw : {};
  return {
    enabled: src.enabled !== false,
    takeProfitPct: clampNumber(src.takeProfitPct, 0, 200, DEFAULT_GROUP_STRATEGY.exit.takeProfitPct),
    stopLossPct: clampNumber(src.stopLossPct, 0, 50, DEFAULT_GROUP_STRATEGY.exit.stopLossPct),
    maxHoldDays: Math.round(clampNumber(src.maxHoldDays, 0, 365, DEFAULT_GROUP_STRATEGY.exit.maxHoldDays)),
  };
}

/** 默认自动交易状态（默认关闭；UI 显式开启） */
export const DEFAULT_GROUP_AUTO = Object.freeze({
  enabled: false,
  /** 组内扫描间隔（毫秒）：5 分钟 */
  intervalMs: 5 * 60 * 1000,
  lastScanAt: 0,
  lastScanDate: "",
  scanCount: 0,
  lastScreenerAt: 0,
  screenerCount: 0,
  screenerError: "",
  lastError: "",
  lastResult: null,
  buysToday: { date: "", count: 0, codes: [] },
});

function isPlainObject(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function pickNum(v, fallback) {
  if (v === null || v === undefined || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function clampNumber(v, lo, hi, fallback) {
  const n = pickNum(v, fallback);
  return Math.min(hi, Math.max(lo, n));
}

/** 问财选股参数归一化 */
function normalizeScreener(raw, type) {
  const src = isPlainObject(raw) ? raw : {};
  const q = typeof src.question === "string" ? src.question.trim() : "";
  return {
    enabled: src.enabled !== false,
    question: q || DEFAULT_SCREENER_QUESTION[type] || DEFAULT_SCREENER_QUESTION.score,
    perpage: Math.round(clampNumber(src.perpage, 10, 100, 100)),
    refreshMs: Math.round(clampNumber(src.refreshMs, 5 * 60 * 1000, 24 * 60 * 60 * 1000, 30 * 60 * 1000)),
  };
}

/**
 * 策略归一化（用户输入一律过一遍）
 * @param {object} [raw]
 * @returns {object} strategy
 */
export function normalizeStrategy(raw = {}) {
  const src = isPlainObject(raw) ? raw : {};
  const type = src.type === "hotSelect" ? "hotSelect" : "score";
  const risk = isPlainObject(src.risk) ? src.risk : {};
  const sizing = isPlainObject(src.sizing) ? src.sizing : {};
  const targetPct = clampNumber(sizing.targetPct, 1, 100, DEFAULT_GROUP_STRATEGY.sizing.targetPct);
  const mode = sizing.mode === "cashPct" ? "cashPct" : "equalWeight";
  return {
    type,
    scoreConfig: normalizeScoreConfig(src.scoreConfig),
    hotConfig: normalizeHotSelectConfig(src.hotConfig),
    screener: normalizeScreener(src.screener, type),
    exit: normalizeExit(src.exit),
    risk: {
      maxPositions: Math.round(clampNumber(risk.maxPositions, 1, 20, DEFAULT_GROUP_STRATEGY.risk.maxPositions)),
      maxBuysPerDay: Math.round(clampNumber(risk.maxBuysPerDay, 1, 100, DEFAULT_GROUP_STRATEGY.risk.maxBuysPerDay)),
      oncePerCodePerDay: risk.oncePerCodePerDay !== false,
      allowAddToExisting: risk.allowAddToExisting !== false,
      minOrderAmount: clampNumber(risk.minOrderAmount, 0, 1000000, DEFAULT_GROUP_STRATEGY.risk.minOrderAmount),
      minCashReservePct: clampNumber(risk.minCashReservePct, 0, 90, DEFAULT_GROUP_STRATEGY.risk.minCashReservePct),
    },
    sizing: {
      mode,
      targetPct,
      cashPct: clampNumber(sizing.cashPct, 1, 100, DEFAULT_GROUP_STRATEGY.sizing.cashPct),
      maxPositionPct: clampNumber(sizing.maxPositionPct, targetPct, 100, Math.max(targetPct, DEFAULT_GROUP_STRATEGY.sizing.maxPositionPct)),
    },
    useSentiment: src.useSentiment !== false,
    useSector: src.useSector !== false,
  };
}

/**
 * 自动交易状态归一化
 * @param {object} [raw]
 * @returns {object} auto
 */
export function normalizeAuto(raw = {}) {
  const src = isPlainObject(raw) ? raw : {};
  const buys = isPlainObject(src.buysToday) ? src.buysToday : {};
  return {
    enabled: src.enabled === true,
    intervalMs: Math.round(clampNumber(src.intervalMs, 60000, 30 * 60 * 1000, DEFAULT_GROUP_AUTO.intervalMs)),
    lastScanAt: Math.max(0, pickNum(src.lastScanAt, 0)),
    lastScanDate: typeof src.lastScanDate === "string" ? src.lastScanDate : "",
    scanCount: Math.max(0, Math.round(pickNum(src.scanCount, 0))),
    /** 问财候选刷新：上次刷新时间 / 本次候选只数 / 错误 */
    lastScreenerAt: Math.max(0, pickNum(src.lastScreenerAt, 0)),
    screenerCount: Math.max(0, Math.round(pickNum(src.screenerCount, 0))),
    screenerError: typeof src.screenerError === "string" ? src.screenerError : "",
    lastError: typeof src.lastError === "string" ? src.lastError : "",
    lastResult: isPlainObject(src.lastResult) ? src.lastResult : null,
    buysToday: {
      date: typeof buys.date === "string" ? buys.date : "",
      count: Math.max(0, Math.round(pickNum(buys.count, 0))),
      codes: Array.isArray(buys.codes) ? buys.codes.filter((c) => typeof c === "string") : [],
    },
  };
}

/**
 * 策略阈值统一出口（score / hotSelect 双口径）
 * @param {object} strategy
 * @returns {{minScore:number,maxPicks:number,maxPositions:number,maxBuysPerDay:number,
 *            oncePerCodePerDay:boolean,allowAddToExisting:boolean,minOrderAmount:number,
 *            minCashReservePct:number,mode:string,targetPct:number,cashPct:number,maxPositionPct:number}}
 */
export function strategyThresholds(strategy) {
  const s = normalizeStrategy(strategy);
  const minScore = s.type === "hotSelect" ? s.hotConfig.minScore : s.scoreConfig.minScore;
  const maxPicks = s.type === "hotSelect" ? s.hotConfig.maxCandidates : s.scoreConfig.maxPicks;
  return {
    minScore,
    maxPicks,
    maxPositions: s.risk.maxPositions,
    maxBuysPerDay: s.risk.maxBuysPerDay,
    oncePerCodePerDay: s.risk.oncePerCodePerDay,
    allowAddToExisting: s.risk.allowAddToExisting,
    minOrderAmount: s.risk.minOrderAmount,
    minCashReservePct: s.risk.minCashReservePct,
    mode: s.sizing.mode,
    targetPct: s.sizing.targetPct,
    cashPct: s.sizing.cashPct,
    maxPositionPct: s.sizing.maxPositionPct,
    exit: s.exit,
  };
}

/**
 * 新建一个策略组（内含完整 paperEngine 账户）
 * @param {{id?:string,name?:string,config?:object,strategy?:object,pool?:Array,createdAt?:string,auto?:object}} [opts]
 */
export function createGroup(opts = {}) {
  const {
    id,
    name,
    config,
    strategy,
    pool,
    createdAt,
    auto,
  } = isPlainObject(opts) ? opts : {};
  const account = createAccount(config, { createdAt, pool });
  return {
    ...account,
    id: String(id ?? ""),
    name: String(name ?? DEFAULT_GROUP_NAME),
    createdAt: createdAt ?? null,
    strategy: normalizeStrategy(strategy),
    auto: normalizeAuto(auto),
  };
}

function nextGroupSeqOf(groups) {
  let max = 0;
  for (const g of Array.isArray(groups) ? groups : []) {
    const m = /^g(\d+)$/.exec(String(g?.id ?? ""));
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max + 1;
}

/**
 * 新建 store（v3 文档）
 * @param {{groups?:Array,activeGroupId?:string,createdAt?:string}} [opts]
 */
export function createStore(opts = {}) {
  const { groups, activeGroupId, createdAt } = isPlainObject(opts) ? opts : {};
  const list = Array.isArray(groups) ? groups.filter((g) => isPlainObject(g)).map((g) => normalizeGroupRecord(g)) : [];
  if (!list.length) {
    list.push(createGroup({ id: "g1", name: DEFAULT_GROUP_NAME, createdAt }));
  }
  const seq = nextGroupSeqOf(list);
  const active = list.some((g) => g.id === activeGroupId) ? activeGroupId : list[0].id;
  return {
    version: PAPER_STORE_VERSION,
    createdAt: createdAt ?? null,
    updatedAt: Date.now(),
    activeGroupId: active,
    nextGroupSeq: seq,
    groups: list,
  };
}

function normalizeGroupRecord(g) {
  const account = createGroup({
    id: g.id,
    name: g.name,
    config: g.config,
    strategy: g.strategy,
    pool: g.pool,
    createdAt: g.createdAt,
    auto: g.auto,
  });
  // 保留账户已有字段（现金/持仓/流水/净值）
  return {
    ...account,
    config: normalizeConfig(g.config),
    cash: pickNum(g.cash, account.cash),
    positions: Array.isArray(g.positions) ? g.positions : [],
    trades: Array.isArray(g.trades) ? g.trades : [],
    nav: Array.isArray(g.nav) ? g.nav : [],
    pool: Array.isArray(g.pool) ? g.pool.filter((p) => isPlainObject(p) && p.code) : [],
  };
}

/**
 * 归一化 store：非 v3 一律返回 null（不迁移 v2）
 * @param {object|null} raw
 * @returns {object|null}
 */
export function normalizeStore(raw) {
  if (!isPlainObject(raw) || raw.version !== PAPER_STORE_VERSION) return null;
  if (!Array.isArray(raw.groups)) return null;
  const list = Array.isArray(raw.groups)
    ? raw.groups.filter((g) => isPlainObject(g) && g.id).map((g) => normalizeGroupRecord(g))
    : [];
  const store = createStore({
    groups: list,
    activeGroupId: raw.activeGroupId,
    createdAt: raw.createdAt,
  });
  return {
    ...store,
    updatedAt: Math.max(store.updatedAt, pickNum(raw.updatedAt, store.updatedAt)),
    nextGroupSeq: Math.max(store.nextGroupSeq, Math.round(pickNum(raw.nextGroupSeq, 0))),
  };
}

/** 查找组 */
export function findGroupById(store, id) {
  const list = Array.isArray(store?.groups) ? store.groups : [];
  return list.find((g) => g.id === id) || null;
}

/** 解析活动组（非法回退第一组） */
export function resolveActiveGroup(store) {
  const list = Array.isArray(store?.groups) ? store.groups : [];
  return findGroupById(store, store?.activeGroupId) || list[0] || null;
}

/** 新增组 */
export function addGroup(store, opts = {}) {
  const base = normalizeStore(store) || createStore({});
  const { id, name, config, strategy, pool, createdAt, auto } = isPlainObject(opts) ? opts : {};
  const seq = Math.max(base.nextGroupSeq, nextGroupSeqOf(base.groups));
  const gid = String(id ?? `g${seq}`);
  if (findGroupById(base, gid)) return base;
  const group = createGroup({ id: gid, name, config, strategy, pool, createdAt, auto });
  return {
    ...base,
    updatedAt: Date.now(),
    nextGroupSeq: seq + 1,
    groups: [...base.groups, group],
  };
}

/** 删除组（至少保留 1 组；删活动组后回退第一组） */
export function removeGroup(store, id) {
  const base = normalizeStore(store) || createStore({});
  if (base.groups.length <= 1) return base;
  const next = base.groups.filter((g) => g.id !== id);
  if (next.length === base.groups.length) return base;
  return {
    ...base,
    updatedAt: Date.now(),
    activeGroupId: base.activeGroupId === id ? next[0].id : base.activeGroupId,
    groups: next,
  };
}

/** 重命名组 */
export function renameGroup(store, id, name) {
  return updateGroup(store, id, (g) => ({ ...g, name: String(name ?? g.name) }));
}

/** 切换活动组 */
export function setActiveGroup(store, id) {
  const base = normalizeStore(store) || createStore({});
  if (!findGroupById(base, id)) return base;
  return { ...base, updatedAt: Date.now(), activeGroupId: id };
}

/** 修改组账户配置（initialCash/slippage/fees） */
export function updateGroupConfig(store, id, patch) {
  return updateGroup(store, id, (g) => ({
    ...g,
    config: normalizeConfig({ ...g.config, ...(isPlainObject(patch) ? patch : {}) }),
  }));
}

/** 修改组策略 */
export function updateGroupStrategy(store, id, patch) {
  return updateGroup(store, id, (g) => ({
    ...g,
    strategy: normalizeStrategy({ ...g.strategy, ...(isPlainObject(patch) ? patch : {}) }),
  }));
}

/** 修改组自动交易状态 */
export function updateGroupAuto(store, id, patch) {
  return updateGroup(store, id, (g) => ({
    ...g,
    auto: normalizeAuto({ ...g.auto, ...(isPlainObject(patch) ? patch : {}) }),
  }));
}

/**
 * 通用不可变更新
 * @param {object} store
 * @param {string} id
 * @param {(group:object)=>object} mutator
 */
export function updateGroup(store, id, mutator) {
  const base = normalizeStore(store) || createStore({});
  if (typeof mutator !== "function") return base;
  return {
    ...base,
    updatedAt: Date.now(),
    groups: base.groups.map((g) => (g.id === id ? mutator(g) : g)),
  };
}

/**
 * 向组自选池追加（去重、只收 6 位 A 股代码）
 * @returns {{store:object, added:Array}}
 */
export function addGroupPoolItems(store, id, items) {
  const base = normalizeStore(store) || createStore({});
  const group = findGroupById(base, id);
  if (!group) return { store: base, added: [] };
  const list = Array.isArray(items) ? items : [items];
  const existing = new Set((group.pool || []).map((p) => p.code));
  const added = [];
  for (const item of list) {
    const code = String(item?.code ?? "").trim();
    if (!/^\d{6}$/.test(code) || existing.has(code)) continue;
    existing.add(code);
    added.push({
      code,
      name: String(item?.name ?? "").trim(),
      addedAt: item?.addedAt || "",
      source: item?.source || "manual",
    });
  }
  if (!added.length) return { store: base, added: [] };
  const next = updateGroup(base, id, (g) => ({ ...g, pool: [...(g.pool || []), ...added] }));
  return { store: next, added };
}

/** 从组自选池移除 */
export function removeGroupPoolItems(store, id, codes) {
  const base = normalizeStore(store) || createStore({});
  const drop = new Set((Array.isArray(codes) ? codes : [codes]).map((c) => String(c ?? "").trim()).filter(Boolean));
  if (!drop.size) return { store: base, removed: 0 };
  let removed = 0;
  const next = updateGroup(base, id, (g) => {
    const kept = (g.pool || []).filter((p) => {
      if (drop.has(p.code)) {
        removed += 1;
        return false;
      }
      return true;
    });
    return { ...g, pool: kept };
  });
  return { store: next, removed };
}

/**
 * 用最新的自动候选替换池内「自动来源」条目，保留人工加入的条目
 *
 * 自动扫描每次问财刷新只动 source === 自动来源 的那些行，
 * 用户手动加的票不受影响；自动来源为空时只清掉旧自动行。
 *
 * @param {object} store
 * @param {string} id
 * @param {Array} items { code, name }
 * @param {string} [source] 默认 "iwencai"
 */
export function mergeGroupPoolAutoPicks(store, id, items, source = "iwencai") {
  const base = normalizeStore(store) || createStore({});
  const group = findGroupById(base, id);
  if (!group) return { store: base, total: 0, picks: 0, dropped: 0 };
  const manual = (group.pool || []).filter((p) => p.source !== source);
  const seen = new Set(manual.map((p) => p.code));
  const picks = [];
  let dropped = 0;
  for (const item of Array.isArray(items) ? items : [items]) {
    const code = String(item?.code ?? "").trim();
    if (!/^\d{6}$/.test(code) || seen.has(code)) {
      dropped += 1;
      continue;
    }
    seen.add(code);
    picks.push({
      code,
      name: String(item?.name ?? "").trim(),
      addedAt: item?.addedAt || "",
      source,
    });
  }
  const next = [...manual, ...picks];
  return {
    store: updateGroup(base, id, (g) => ({ ...g, pool: next })),
    total: next.length,
    picks: picks.length,
    dropped,
  };
}

/** 整体覆盖组自选池（去重；空数组视为清空意图） */
export function replaceGroupPool(store, id, items) {
  const base = normalizeStore(store) || createStore({});
  const seen = new Set();
  const next = [];
  let dropped = 0;
  for (const item of Array.isArray(items) ? items : [items]) {
    const code = String(item?.code ?? "").trim();
    if (!/^\d{6}$/.test(code) || seen.has(code)) {
      dropped += 1;
      continue;
    }
    seen.add(code);
    next.push({
      code,
      name: String(item?.name ?? "").trim(),
      addedAt: item?.addedAt || "",
      source: item?.source || "manual",
    });
  }
  const group = findGroupById(base, id);
  const before = group ? (group.pool || []).length : 0;
  return {
    store: updateGroup(base, id, (g) => ({ ...g, pool: next })),
    total: next.length,
    before,
    dropped,
  };
}

/** 清空组自选池 */
export function clearGroupPool(store, id) {
  return updateGroup(normalizeStore(store) || createStore({}), id, (g) => ({ ...g, pool: [] }));
}

/**
 * 重置组账户：保留组、策略、自选池，清空现金/持仓/流水/净值
 * @param {object} store
 * @param {string} id
 * @param {object} [config]
 */
export function resetGroupAccount(store, id, config) {
  const base = normalizeStore(store) || createStore({});
  const group = findGroupById(base, id);
  if (!group) return base;
  const fresh = createAccount(config || group.config, { createdAt: group.createdAt, pool: group.pool });
  return updateGroup(base, id, (g) => ({
    ...g,
    ...fresh,
    id: g.id,
    name: g.name,
    createdAt: g.createdAt,
    strategy: g.strategy,
    auto: normalizeAuto({ ...g.auto, lastScanAt: 0, lastScanDate: "", buysToday: { date: "", count: 0, codes: [] } }),
  }));
}

/** 组摘要（re-export 引擎 summarizeAccount，附加组信息） */
export function summarizeGroup(group) {
  if (!isPlainObject(group)) return null;
  return {
    id: group.id,
    name: group.name,
    ...summarizeAccount(group),
  };
}