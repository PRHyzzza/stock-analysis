/**
 * usePaperAccount — 模拟盘多分组账户（**单例**）
 *
 * 定位：把 `utils/paperEngine.js` 的纯函数接到「实时行情 + localStorage」上。
 * 纯函数层零依赖，本文件只负责 I/O 与状态。
 *
 * 运行模型（v3）：
 *   每个策略组一个独立子账户（cash/positions/trades/nav/pool）。
 *   用户手动买卖 → 取当前实时价 → previewOrder 校验 → applyOrder 立即成交。
 *   每组可选「盘中定时自动买入」：按组策略对自选池打分，Top-K 买入，break 只评分不下单。
 *   没有自动卖出、没有止损，卖出仍手动。
 *
 * 铁律遵守：
 *   - 单例：多组件共享同一份 store。
 *   - 失败保留旧数据：取价/下单失败不清空，只回错误文案。
 *   - 本地日期一律 `marketTime.getToday()`，禁止 toISOString。
 *   - 交易时段只走 `marketTime`，不在组件手写 9:30/15:05/15:30。
 *   - 金额/百分比口径走 `utils/format.js`（组件层），本文件只出数值。
 */
import { ref, computed } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { getFuyaoKey } from "../utils/fuyao.js";

import { getAfterHoursStatus, getMarketStatus, getToday } from "../utils/marketTime.js";
import {
  ACCOUNT_VERSION,
  applyOrder,
  createAccount,
  dayChange,
  normalizeConfig,
  previewOrder,
  recordNav,
  summarizeAccount,
  valuePositions,
} from "../utils/paperEngine.js";
import { overnightGaps, summarizeMatches } from "../utils/paperReview.js";
import { describeScore, scoreBars } from "../utils/paperScore.js";
import { DEFAULT_HOT_SELECT_CONFIG, describeHotCandidate, scoreHotCandidate } from "../utils/hotSelect.js";
import { sentimentOf, sectorBoostOf } from "../utils/marketSentiment.js";
import { auctionFlagsOf, promotionStats } from "../utils/eventSignals.js";
import { queryIwencai } from "./iwencaiClient.js";
import { pickPaperPoolCandidates } from "./useIwencaiRobot.js";
import {
  PAPER_STORE_VERSION,
  addGroup,
  addGroupPoolItems,
  clearGroupPool,
  createGroup,
  createStore,
  findGroupById,
  mergeGroupPoolAutoPicks,
  normalizeStore,
  normalizeStrategy,
  removeGroup,
  removeGroupPoolItems,
  renameGroup,
  replaceGroupPool,
  resetGroupAccount,
  resolveActiveGroup,
  setActiveGroup,
  strategyThresholds,
  summarizeGroup,
  updateGroup,
  updateGroupAuto,
  updateGroupConfig,
  updateGroupStrategy,
} from "../utils/paperGroups.js";
import { planAutoBuys, planAutoSells, scoreGroupCandidates, summarizeAutoRound } from "../utils/paperAutoBuy.js";

/** 文档持久化键（v3） */
const STORE_KEY = "stock-analysis-paper-v3";
/** 旧版键：v3 首次初始化时删除 */
const LEGACY_ACCOUNT_KEY = "stock-analysis-paper-account";
const LEGACY_POOL_KEY = "stock-analysis-paper-pool";

/** 单票最少 K 线根数 */
const MIN_BARS = 60;
/** 拉取日 K 的条数上限 */
const KLINE_LIMIT = 2000;
const HOT_SCORE_CONFIG = DEFAULT_HOT_SELECT_CONFIG;
const HOT_MONEY_CONCURRENCY = 3;
const HOT_MONEY_FAIL_LIMIT = 3;
const HOT_INTRADAY_MAX = 20;
const NAV_THROTTLE_MS = 5 * 60 * 1000;
const REVIEW_MAX_CODES = 20;

function readJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

/** 本地 HH:mm（成交时间，仅用于流水展示） */
function hhmm(at = new Date()) {
  return `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
}

/** 并发闸门：固定 worker 数拉取，结果按输入顺序回填 */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const i = cursor;
      cursor += 1;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

/** 默认三组：趋势 / 热榜 / 均衡 */
function defaultGroups() {
  return [
    createGroup({ id: "g1", name: "趋势组", strategy: { type: "score", scoreConfig: { minScore: 60, maxPicks: 2 } } }),
    createGroup({ id: "g2", name: "热榜组", strategy: { type: "hotSelect" } }),
    createGroup({ id: "g3", name: "均衡组", strategy: { type: "score" } }),
  ];
}

function initFreshStore() {
  try {
    localStorage.removeItem(LEGACY_ACCOUNT_KEY);
    localStorage.removeItem(LEGACY_POOL_KEY);
  } catch {
    /* 忽略 */
  }
  return normalizeStore(createStore({ groups: defaultGroups(), activeGroupId: "g1" })) || createStore({ groups: defaultGroups() });
}

/** 单例 */
let _instance = null;

export function usePaperAccount() {
  if (_instance) return _instance;

  const store = ref(normalizeStore(readJson(STORE_KEY, null)) || initFreshStore());
  const activeGroupId = ref(store.value.activeGroupId);
  const groups = computed(() => store.value.groups);
  const activeGroup = computed(() => resolveActiveGroup(store.value) || groups.value[0]);
  /** 兼容旧调用：account 即当前活动组 */
  const account = computed(() => activeGroup.value);
  const pool = computed(() => activeGroup.value?.pool || []);

  const error = ref("");
  const busy = ref(false);
  /** 持仓最新价：code → price */
  const prices = ref({});
  /** 持仓昨收：code → prevClose */
  const prevCloses = ref({});
  const missingPrices = ref([]);
  const marketStatus = ref(getMarketStatus());

  const ticket = ref({
    code: "",
    name: "",
    price: null,
    prevClose: null,
    high: null,
    low: null,
    volume: null,
    changePct: null,
    loading: false,
    error: "",
  });

  const scoreInfo = ref({ code: "", loading: false, res: null, text: "", error: "" });
  const overnight = ref({ loading: false, data: null, error: "" });
  const poolScores = ref({});
  const poolScoreBusy = ref(false);
  const poolScoreProgress = ref({ done: 0, total: 0 });

  const sentiment = ref(null);
  const sentimentInfo = computed(() => sentimentOf(sentiment.value));
  const sentimentError = ref("");
  const sentimentLoading = ref(false);
  let sentimentDate = "";
  let sentimentFetchedAt = 0;

  const sectorStrength = ref({ quotes: [], by_stock: [] });
  const sectorError = ref("");
  const sectorLoading = ref(false);
  const sectorQuoteMap = computed(() => {
    const map = new Map();
    for (const q of sectorStrength.value?.quotes || []) map.set(q.thscode, q.change_pct);
    return map;
  });

  const ladder = ref(null);
  const ladderError = ref("");
  const ladderLoading = ref(false);
  const ladderInfo = computed(() => promotionStats(ladder.value?.days || []));
  let ladderFetchedAt = 0;

  const auctionFlags = ref(new Map());
  const auctionError = ref("");
  const auctionLoading = ref(false);
  let auctionFetchedAt = 0;

  let lastNavAt = 0;

  // ── 串行锁（下单 / 自动扫描 / CRUD / 池编辑）────────────────
  let chain = Promise.resolve();
  function withStoreLock(fn) {
    const run = chain.then(fn, fn);
    chain = run.then(() => undefined, () => undefined);
    return run;
  }

  function persist() {
    writeJson(STORE_KEY, store.value);
  }

  function setStore(next) {
    if (!next) return false;
    store.value = next;
    persist();
    return true;
  }

  // ── 账户派生 ─────────────────────────────────────────────
  function nzShares(v) {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }

  const summary = computed(() => summarizeAccount(account.value));
  const today = computed(() => dayChange(account.value));

  /** 活动组持仓估值 */
  const valuation = computed(() => valuePositions(account.value, prices.value));
  const positionRows = computed(() =>
    valuation.value.rows.map((p) => {
      const prev = Number(prevCloses.value[p.code]);
      const hasPrev = Number.isFinite(prev) && prev > 0 && p.price != null;
      const dayPnl = hasPrev ? (p.price - prev) * nzShares(p.shares) : null;
      return {
        ...p,
        name: p.name || pool.value.find((x) => x.code === p.code)?.name || "",
        prevClose: hasPrev ? prev : null,
        dayPnl,
        dayPnlPct: hasPrev ? ((p.price - prev) / prev) * 100 : null,
      };
    })
  );

  const liveEquity = computed(() => summary.value.cash + valuation.value.marketValue);

  /** 当前时刻标的允许的会话 */
  function currentSession(code, at = new Date()) {
    const s = getMarketStatus(code, at);
    if (s.state === "open") return "continuous";
    if (s.state !== "post") return "";
    return getAfterHoursStatus(code, at).available ? "afterHours" : "";
  }

  const tradeSession = computed(() => {
    if (!marketStatus.value) return "";
    return currentSession(ticket.value.code || "");
  });
  const canTrade = computed(() => tradeSession.value !== "");
  const afterHoursInfo = computed(() => {
    if (!marketStatus.value) return getAfterHoursStatus("");
    return getAfterHoursStatus(ticket.value.code || "");
  });
  const tradeBlockedReason = computed(() => {
    const s = marketStatus.value;
    if (!s) return "交易时段未知";
    if (s.state === "open") return "";
    if (s.state === "holiday") return `今日非交易日${s.holidayName ? `（${s.holidayName}）` : ""}`;
    if (s.state === "pre") return `未开盘（${s.openAt} 开盘）`;
    if (s.state === "break") return `午间休市（${s.resumeAt} 恢复）`;
    if (s.state === "post") {
      const ah = afterHoursInfo.value;
      if (ah.available) return "";
      return ah.reason || `已收盘（${s.closeAt} 收盘）`;
    }
    return "当前不可交易";
  });

  function refreshStatus() {
    marketStatus.value = getMarketStatus();
    return marketStatus.value;
  }

  // ── 分组 CRUD ─────────────────────────────────────────────
  function selectGroup(id) {
    const next = setActiveGroup(store.value, id);
    activeGroupId.value = next.activeGroupId;
    setStore(next);
    return next.activeGroupId;
  }

  function createGroupEntry({ name, initialCash, strategy } = {}) {
    const next = addGroup(store.value, { name, config: { initialCash }, strategy });
    // 新建后立即切到新组（交互闭环：建完即看）
    const newId = next.groups[next.groups.length - 1].id;
    const active = setActiveGroup(next, newId);
    activeGroupId.value = active.activeGroupId;
    setStore(active);
    return findGroupById(active, newId);
  }

  function deleteGroup(id) {
    const base = store.value;
    if (base.groups.length <= 1) return base.groups.length;
    const next = removeGroup(base, id);
    if (next === base) return base.groups.length;
    if (next.activeGroupId !== base.activeGroupId) activeGroupId.value = next.activeGroupId;
    setStore(next);
    return next.groups.length;
  }

  function renameGroupEntry(id, name) {
    const n = String(name ?? "").trim();
    if (!n) return;
    const current = findGroupById(store.value, id);
    if (current && current.name === n) return;
    setStore(renameGroup(store.value, id, n));
  }

  function updateConfig(id, patch) {
    setStore(updateGroupConfig(store.value, id, patch));
  }

  function updateStrategy(id, patch) {
    setStore(updateGroupStrategy(store.value, id, patch));
  }

  function updateAuto(id, patch) {
    setStore(updateGroupAuto(store.value, id, patch));
  }

  // ── 自选池（保留旧 API，默认活动组）─────────────────────────
  function addToPool(items, opts = {}) {
    const groupId = opts.groupId || activeGroup.value.id;
    const { store: next, added } = addGroupPoolItems(store.value, groupId, items);
    setStore(next);
    return added;
  }

  function removeFromPool(code, opts = {}) {
    const groupId = opts.groupId || activeGroup.value.id;
    const { store: next, removed } = removeGroupPoolItems(store.value, groupId, [code]);
    setStore(next);
    return removed > 0;
  }

  function removeFromPoolBatch(codes, opts = {}) {
    const groupId = opts.groupId || activeGroup.value.id;
    const { store: next, removed } = removeGroupPoolItems(store.value, groupId, codes);
    setStore(next);
    return removed;
  }

  function replacePool(items, opts = {}) {
    const groupId = opts.groupId || activeGroup.value.id;
    const result = replaceGroupPool(store.value, groupId, items);
    setStore(result.store);
    return { total: result.total, before: result.before, dropped: result.dropped };
  }

  function clearPool(opts = {}) {
    const groupId = opts.groupId || activeGroup.value.id;
    setStore(clearGroupPool(store.value, groupId));
  }

  function reloadPool() {
    const disk = normalizeStore(readJson(STORE_KEY, null));
    if (!disk) return pool.value.length;
    store.value = disk;
    activeGroupId.value = disk.activeGroupId;
    return pool.value.length;
  }

  // ── 行情 ──────────────────────────────────────────────────
  async function fetchQuote(code) {
    try {
      const q = await invoke("get_stock_quote", { code });
      if (!q || !(Number(q.price) > 0)) return null;
      return q;
    } catch {
      return null;
    }
  }

  async function loadTicket(code) {
    const c = String(code ?? "").trim();
    ticket.value = { code: c, name: "", price: null, prevClose: null, high: null, low: null, volume: null, changePct: null, loading: true, error: "" };
    if (!/^\d{6}$/.test(c)) {
      ticket.value = { ...ticket.value, loading: false, error: "请输入 6 位 A 股代码" };
      return null;
    }
    const q = await fetchQuote(c);
    if (!q) {
      ticket.value = { ...ticket.value, loading: false, error: "取不到实时行情（停牌或代码不存在）" };
      return null;
    }
    ticket.value = {
      code: c,
      name: q.name || "",
      price: Number(q.price) || null,
      prevClose: Number(q.prevClose) || null,
      high: Number(q.high) || null,
      low: Number(q.low) || null,
      volume: Number.isFinite(Number(q.volume)) ? Number(q.volume) : null,
      changePct: Number.isFinite(Number(q.changePct)) ? Number(q.changePct) : null,
      loading: false,
      error: "",
    };
    return q;
  }

  function preview(side, shares, session) {
    const t = ticket.value;
    if (!t?.code || !(Number(t.price) > 0)) return null;
    return previewOrder(account.value, {
      side,
      code: t.code,
      name: t.name,
      quote: { price: t.price, prevClose: t.prevClose, high: t.high, low: t.low, volume: t.volume },
      shares,
      date: getToday(),
      session: session || currentSession(t.code) || "continuous",
    });
  }

  /** 刷新全部组持仓最新价（一次批量接口） */
  async function refreshPrices() {
    const codes = Array.from(new Set(
      groups.value.flatMap((g) => (g.positions || []).map((p) => p.code)).filter(Boolean)
    ));
    if (!codes.length) {
      prices.value = {};
      prevCloses.value = {};
      missingPrices.value = [];
      return {};
    }
    try {
      const list = await invoke("get_stock_quotes_batch", { codes });
      const map = {};
      const prevMap = {};
      for (const q of Array.isArray(list) ? list : []) {
        const px = Number(q?.price);
        const prev = Number(q?.prevClose);
        if (q?.code && Number.isFinite(px) && px > 0) {
          map[q.code] = px;
          if (Number.isFinite(prev) && prev > 0) prevMap[q.code] = prev;
        }
      }
      prices.value = map;
      prevCloses.value = prevMap;
      missingPrices.value = codes.filter((c) => !(map[c] > 0));
      return map;
    } catch {
      missingPrices.value = codes;
      return prices.value;
    }
  }

  /** 记录某组当日净值 */
  function refreshNavForGroup(group, priceMap, at = hhmm()) {
    const res = recordNav(group, { date: getToday(), prices: priceMap, at });
    if (!res.account) return { recorded: false, nav: null };
    return { recorded: !!res.nav, account: res.account, nav: res.nav };
  }

  /**
   * 逐组记录净值（不含 I/O 取值）
   * @param {boolean} force
   */
  function refreshNav(force = false) {
    refreshStatus();
    const st = marketStatus.value;
    if (!st?.isTradingDay) return { recorded: false, reason: "非交易日" };
    if (!force && Date.now() - lastNavAt < NAV_THROTTLE_MS) return { recorded: false, reason: "节流中" };
    let recorded = 0;
    const map = prices.value;
    const next = { ...store.value, groups: store.value.groups.map((g) => {
      const positions = g.positions || [];
      const missing = positions.filter((p) => !(map[p.code] > 0));
      if (positions.length && missing.length) return g;
      const res = refreshNavForGroup(g, map);
      if (res.recorded) recorded += 1;
      return res.account || g;
    }) };
    if (recorded) setStore(next);
    lastNavAt = Date.now();
    return { recorded: recorded > 0, nav: recorded > 0 };
  }

  async function maybeRecordNav(force = false) {
    refreshStatus();
    if (!marketStatus.value?.isTradingDay) return { recorded: false, reason: "非交易日" };
    await refreshPrices();
    return refreshNav(force);
  }

  // ── 下单（手动 / 自动）───────────────────────────────────
  /**
   * @param {"buy"|"sell"} side
   * @param {{code:string, shares:number, name?:string, meta?:object, groupId?:string}} req
   * @returns {Promise<{ok:boolean, reason:string, trade?:object, order?:object}>}
   */
  async function placeOrder(side, req = {}) {
    if (busy.value) return { ok: false, reason: "上一笔委托还在处理中" };
    const code = String(req.code ?? "").trim();
    if (!/^\d{6}$/.test(code)) return { ok: false, reason: "请输入 6 位 A 股代码" };

    return withStoreLock(async () => {
      refreshStatus();
      const session = currentSession(code);
      if (!session) {
        const reason = marketStatus.value?.state === "post"
          ? getAfterHoursStatus(code).reason || tradeBlockedReason.value
          : tradeBlockedReason.value;
        return { ok: false, reason: reason || "当前不在交易时段" };
      }

      busy.value = true;
      error.value = "";
      try {
        const q = await fetchQuote(code);
        if (!q) return { ok: false, reason: "取不到实时行情，本次未成交" };
        const groupId = req.groupId || activeGroup.value.id;
        const group = findGroupById(store.value, groupId);
        if (!group) return { ok: false, reason: "账户不存在" };

        const date = getToday();
        const order = previewOrder(group, {
          side,
          code,
          name: q.name || req.name || "",
          quote: { price: q.price, prevClose: q.prevClose, high: q.high, low: q.low, volume: q.volume },
          shares: req.shares,
          date,
          session,
          meta: req.meta || null,
        });
        if (!order.ok) return { ok: false, reason: order.reason, maxShares: order.maxShares };

        const res = applyOrder(group, order, { date, time: hhmm() });
        if (!res.account) return { ok: false, reason: res.error || "下单失败" };

        setStore(updateGroup(store.value, groupId, () => res.account));
        await refreshPrices();
        refreshNav(true);
        ticket.value = { ...ticket.value, price: Number(q.price) || ticket.value.price };
        return { ok: true, reason: "", trade: res.trade, order };
      } catch (e) {
        return { ok: false, reason: String(e?.message || e || "下单失败") };
      } finally {
        busy.value = false;
      }
    });
  }

  const buy = (req) => placeOrder("buy", req);
  const sell = (req) => placeOrder("sell", req);

  // ── 复盘 ──────────────────────────────────────────────────
  const review = computed(() => summarizeMatches(account.value));

  async function loadOvernightReview(force = false) {
    if (overnight.value.loading) return overnight.value.data;
    if (overnight.value.data && !force) return overnight.value.data;
    const buys = (account.value.trades || []).filter((t) => t.side === "buy");
    if (!buys.length) {
      overnight.value = { loading: false, data: overnightGaps([], {}), error: "" };
      return overnight.value.data;
    }
    const codes = Array.from(new Set(buys.map((t) => t.code))).slice(0, REVIEW_MAX_CODES);
    overnight.value = { loading: true, data: overnight.value.data, error: "" };
    const barsByCode = {};
    const failed = [];
    for (const code of codes) {
      const bars = await fetchBars(code);
      if (bars.length) barsByCode[code] = bars;
      else failed.push(code);
    }
    const data = overnightGaps(account.value.trades, barsByCode);
    overnight.value = {
      loading: false,
      data,
      error: failed.length ? `${failed.length} 只标的取不到日 K，已从样本中排除` : "",
    };
    return data;
  }

  // ── 日 K 与打分 ──────────────────────────────────────────
  async function fetchBars(code) {
    let bars = [];
    try {
      const local = await invoke("get_kline_history", { code, period: "day", limit: KLINE_LIMIT });
      if (Array.isArray(local)) bars = local;
    } catch {
      /* 库未初始化属正常 */
    }
    if (bars.length >= MIN_BARS) return bars;
    try {
      const remote = await invoke("get_stock_kline", { code, period: "day", apiKey: getFuyaoKey() });
      if (Array.isArray(remote) && remote.length > bars.length) return remote;
      return bars;
    } catch {
      return bars;
    }
  }

  async function loadSentiment(force = false) {
    const key = getFuyaoKey();
    if (!key) {
      sentiment.value = null;
      sentimentDate = "";
      sentimentError.value = "未配置同花顺 API Key，情绪与题材不参与打分";
      return sentimentInfo.value;
    }
    const todayStr = getToday();
    const fresh = !force && sentimentDate === todayStr && !!sentiment.value && Date.now() - sentimentFetchedAt < 5 * 60 * 1000;
    if (fresh) return sentimentInfo.value;
    if (sentimentLoading.value) return sentimentInfo.value;
    sentimentLoading.value = true;
    try {
      const data = await invoke("get_market_sentiment", { date: todayStr, apiKey: key });
      sentiment.value = data || null;
      sentimentDate = data ? todayStr : "";
      sentimentFetchedAt = Date.now();
      sentimentError.value = data ? "" : "情绪接口返回空数据";
    } catch (e) {
      sentiment.value = null;
      sentimentDate = "";
      sentimentError.value = String(e?.message || e);
    } finally {
      sentimentLoading.value = false;
    }
    return sentimentInfo.value;
  }

  async function loadSectorStrength(codes, opts = {}) {
    const merge = !!opts.merge;
    const list = (Array.isArray(codes) ? codes : []).map((c) => String(c ?? "").trim()).filter((c) => /^\d{6}$/.test(c));
    if (!list.length) return null;
    const key = getFuyaoKey();
    if (!key) {
      sectorStrength.value = { quotes: [], by_stock: [] };
      sectorError.value = "未配置同花顺 API Key，题材强度不可用";
      return null;
    }
    sectorLoading.value = true;
    try {
      const data = await invoke("get_sector_strength", { codes: list, apiKey: key });
      const prev = sectorStrength.value || { quotes: [], by_stock: [] };
      const byMap = new Map((merge ? prev.by_stock || [] : []).map((x) => [x.code, x]));
      for (const x of data?.by_stock || []) byMap.set(x.code, x);
      const quoteMap = new Map((merge ? prev.quotes || [] : []).map((q) => [q.thscode, q.change_pct]));
      for (const q of data?.quotes || []) quoteMap.set(q.thscode, q.change_pct);
      sectorStrength.value = {
        quotes: [...quoteMap.entries()].map(([thscode, change_pct]) => ({ thscode, change_pct })),
        by_stock: [...byMap.values()],
      };
      sectorError.value = "";
      return data;
    } catch (e) {
      if (!merge) sectorStrength.value = { quotes: [], by_stock: [] };
      sectorError.value = String(e?.message || e);
      return null;
    } finally {
      sectorLoading.value = false;
    }
  }

  function sectorBoostFor(code) {
    const c = String(code ?? "");
    const hit = (sectorStrength.value?.by_stock || []).find((x) => x.code === c);
    if (!hit) return { available: false, boost: 0, best: null, reason: "无板块数据" };
    return sectorBoostOf(hit.sectors, sectorQuoteMap.value);
  }

  const benchBars = ref([]);
  let benchDate = "";

  async function loadBench() {
    const todayStr = getToday();
    if (benchDate === todayStr && benchBars.value.length >= 21) return benchBars.value;
    try {
      const bars = await invoke("get_stock_kline", { code: "sh000001", period: "day", apiKey: getFuyaoKey() });
      if (Array.isArray(bars) && bars.length >= 21) {
        benchBars.value = bars;
        benchDate = todayStr;
      }
    } catch {
      /* 基准缺失不是错误 */
    }
    return benchBars.value;
  }

  function benchRet20PctNow() {
    const bars = benchBars.value;
    if (!Array.isArray(bars) || bars.length < 21) return null;
    const last = Number(bars[bars.length - 1]?.close);
    const prev = Number(bars[bars.length - 21]?.close);
    if (!(prev > 0) || !(last > 0)) return null;
    return (last / prev - 1) * 100;
  }

  async function loadScore(code) {
    const c = String(code ?? "").trim();
    scoreInfo.value = { code: c, loading: true, res: null, text: "", error: "", sector: null };
    if (!/^\d{6}$/.test(c)) {
      scoreInfo.value = { ...scoreInfo.value, loading: false, error: "代码不合法" };
      return null;
    }
    const bars = await fetchBars(c);
    if (!bars.length) {
      scoreInfo.value = { ...scoreInfo.value, loading: false, error: "没有日 K 数据，无法打分" };
      return null;
    }
    await loadSentiment();
    await loadSectorStrength([c], { merge: true });
    await loadBench();
    const boost = sectorBoostFor(c);
    const res = scoreBars(bars.slice(-200), c, {
      regimeFactor: sentimentInfo.value?.factor ?? 1,
      sectorBoost: boost.boost,
      benchRet20Pct: benchRet20PctNow(),
    });
    scoreInfo.value = {
      code: c,
      loading: false,
      res,
      text: describeScore(res),
      error: res.enough ? "" : `日 K 仅 ${res.bars} 根（不足 60 根），无法打分`,
      sector: boost,
    };
    return res;
  }

  async function loadHotScoreInputs(codes) {
    const list = (Array.isArray(codes) ? codes : []).map((c) => String(c ?? "").trim()).filter((c) => /^\d{6}$/.test(c));
    const quoteMap = {};
    const hotMap = {};
    const moneyByCode = {};
    const intradayByCode = {};
    if (!list.length) return { quoteMap, hotMap, moneyByCode, intradayByCode };

    try {
      const quotes = await invoke("get_stock_quotes_batch", { codes: list });
      for (const q of Array.isArray(quotes) ? quotes : []) if (q?.code) quoteMap[q.code] = q;
    } catch {
      /* 缺失 */
    }
    try {
      const data = await invoke("get_hot_list", { apiKey: getFuyaoKey() || null });
      for (const h of Array.isArray(data?.stock_list) ? data.stock_list : []) {
        const c = String(h?.code || "").trim();
        if (c) hotMap[c] = h;
      }
    } catch {
      /* 缺失 */
    }

    let consecutive = 0;
    let tripped = false;
    await mapLimit(list, HOT_MONEY_CONCURRENCY, async (code) => {
      if (tripped) return;
      try {
        const data = await invoke("get_stock_money_flow", { code });
        if (data && typeof data === "object") {
          moneyByCode[code] = data;
          consecutive = 0;
        } else {
          consecutive += 1;
          if (consecutive >= HOT_MONEY_FAIL_LIMIT) tripped = true;
        }
      } catch {
        consecutive += 1;
        if (consecutive >= HOT_MONEY_FAIL_LIMIT) tripped = true;
      }
    });

    await mapLimit(list.slice(0, HOT_INTRADAY_MAX), HOT_MONEY_CONCURRENCY, async (code) => {
      try {
        const data = await invoke("get_stock_intraday", { code });
        if (Array.isArray(data?.items) && data.items.length) intradayByCode[code] = data;
      } catch {
        /* 缺失 */
      }
    });
    return { quoteMap, hotMap, moneyByCode, intradayByCode };
  }

  async function loadPoolScores(force = false) {
    if (poolScoreBusy.value) return;
    const codes = pool.value.map((p) => p.code);
    if (!codes.length) {
      poolScores.value = {};
      loadSentiment(force).catch(() => {});
      loadLadder(force).catch(() => {});
      return;
    }
    const todayStr = getToday();
    const keep = new Set(codes);
    const base = {};
    for (const [code, entry] of Object.entries(poolScores.value)) if (keep.has(code)) base[code] = entry;
    poolScores.value = base;
    const todo = codes.filter((c) => force || poolScores.value[c]?.at !== todayStr);
    if (!todo.length) return;

    poolScoreBusy.value = true;
    poolScoreProgress.value = { done: 0, total: todo.length };
    try {
      await loadSentiment(force);
      await loadSectorStrength(codes);
      await loadBench();
      await loadLadder(force);
      await loadAuction(codes, force);
      const regime = sentimentInfo.value?.factor ?? 1;
      const benchRet = benchRet20PctNow();
      const hotInputs = await loadHotScoreInputs(todo);
      for (let i = 0; i < todo.length; i++) {
        const code = todo[i];
        const name = pool.value.find((p) => p.code === code)?.name || "";
        const bars = await fetchBars(code);
        const boost = sectorBoostFor(code);
        const hot = bars.length
          ? scoreHotCandidate({
              code,
              name,
              hot: hotInputs.hotMap[code] || null,
              quote: hotInputs.quoteMap[code] || null,
              bars,
              money: hotInputs.moneyByCode[code] || null,
              intraday: hotInputs.intradayByCode[code] || null,
              context: { sectorBoost: boost?.available ? Number(boost.boost) || 0 : 0, sentimentFactor: regime },
              config: HOT_SCORE_CONFIG,
            })
          : null;
        const hotError = hot ? (hot.enough ? "" : hot.missing?.[0] || "日K不足") : "没有日 K 数据";
        let entry;
        if (!bars.length) {
          entry = { res: null, text: "", error: "没有日 K 数据，无法打分", at: todayStr, sector: null, hot, hotText: "", hotError };
        } else {
          const res = scoreBars(bars.slice(-200), code, { regimeFactor: regime, sectorBoost: boost.boost, benchRet20Pct: benchRet });
          entry = {
            res,
            text: describeScore(res),
            error: res.enough ? "" : `日 K 仅 ${res.bars} 根（不足 60 根）`,
            at: todayStr,
            sector: boost,
            hot,
            hotText: hot ? describeHotCandidate(hot) : "",
            hotError,
          };
        }
        poolScores.value = { ...poolScores.value, [code]: entry };
        poolScoreProgress.value = { done: i + 1, total: todo.length };
      }
    } finally {
      poolScoreBusy.value = false;
    }
  }

  // ── 连板 / 竞价 ──────────────────────────────────────────
  async function loadLadder(force = false) {
    const key = getFuyaoKey();
    if (!key) {
      ladder.value = null;
      ladderError.value = "未配置同花顺 API Key，连板晋级不可用";
      return ladderInfo.value;
    }
    if (!force && ladder.value && Date.now() - ladderFetchedAt < 10 * 60 * 1000) return ladderInfo.value;
    if (ladderLoading.value) return ladderInfo.value;
    ladderLoading.value = true;
    try {
      const data = await invoke("get_limit_up_ladder", { apiKey: key });
      ladder.value = data || null;
      ladderFetchedAt = Date.now();
      ladderError.value = data?.days?.length ? "" : "连板天梯返回空数据";
    } catch (e) {
      ladder.value = null;
      ladderError.value = String(e?.message || e);
    } finally {
      ladderLoading.value = false;
    }
    return ladderInfo.value;
  }

  async function loadAuction(codes, force = false) {
    const list = (Array.isArray(codes) ? codes : []).map((c) => String(c ?? "").trim()).filter((c) => /^\d{6}$/.test(c));
    if (!list.length) {
      auctionFlags.value = new Map();
      return null;
    }
    const key = getFuyaoKey();
    if (!key) {
      auctionFlags.value = new Map();
      auctionError.value = "未配置同花顺 API Key，竞价异动不可用";
      return null;
    }
    if (!force && auctionFetchedAt && Date.now() - auctionFetchedAt < 5 * 60 * 1000) return auctionFlags.value;
    if (auctionLoading.value) return auctionFlags.value;
    auctionLoading.value = true;
    try {
      const data = await invoke("get_auction_opportunities", { codes: list, date: getToday(), apiKey: key });
      auctionFlags.value = auctionFlagsOf(data?.items || []);
      auctionFetchedAt = Date.now();
      auctionError.value = "";
      return auctionFlags.value;
    } catch (e) {
      auctionFlags.value = new Map();
      auctionError.value = String(e?.message || e);
      return null;
    } finally {
      auctionLoading.value = false;
    }
  }

  function auctionOf(code) {
    return auctionFlags.value.get(String(code ?? "")) || null;
  }

  // ── 自动扫描 ─────────────────────────────────────────────
  let autoScanBusy = false;

  /**
   * 一轮自动买入扫描（每组独立）
   * @param {{groupIds?:string[], force?:boolean}} [opts]
   * @returns {Promise<{startedAt:number, groups:Array}>}
   */
  async function runAutoScan(opts = {}) {
    if (autoScanBusy) return { startedAt: Date.now(), groups: [], skipped: "已在扫描中" };
    autoScanBusy = true;
    const startedAt = Date.now();
    const out = [];
    try {
      refreshStatus();
      const st = marketStatus.value;
      if (!st?.isTradingDay) return { startedAt, groups: groups.value.map((g) => ({ id: g.id, name: g.name, status: "skipped", reason: "非交易日" })) };
      if (st.state !== "open" && st.state !== "break") {
        return { startedAt, groups: groups.value.map((g) => ({ id: g.id, name: g.name, status: "skipped", reason: `当前时段不可扫描（${st.state}）` })) };
      }
      const targetIds = Array.isArray(opts.groupIds) && opts.groupIds.length
        ? opts.groupIds
        : store.value.groups.filter((g) => g.auto?.enabled && (opts.force || startedAt - (g.auto?.lastScanAt || 0) >= (g.auto?.intervalMs || 0))).map((g) => g.id);
      if (!targetIds.length) return { startedAt, groups: [] };

      // 问财候选刷新：每组独立节流，自动候选替换池内旧「iwencai」条目（人工条目保留）
      for (const id of targetIds) {
        const g = findGroupById(store.value, id);
        if (!g) continue;
        const sc = g.strategy?.screener;
        if (!sc?.enabled) continue;
        const last = Number(g.auto?.lastScreenerAt || 0);
        if (!opts.force && startedAt - last < (sc.refreshMs || 0)) continue;
        try {
          const data = await queryIwencai(sc.question, 1, sc.perpage || 100);
          const picks = pickPaperPoolCandidates(data?.datas || []);
          store.value = mergeGroupPoolAutoPicks(store.value, id, picks).store;
          store.value = updateGroupAuto(store.value, id, {
            lastScreenerAt: startedAt,
            screenerCount: picks.length,
            screenerError: picks.length ? "" : "问财返回空结果",
          });
          persist();
        } catch (e) {
          store.value = updateGroupAuto(store.value, id, {
            lastScreenerAt: startedAt,
            screenerError: String(e?.message || e),
          });
          persist();
        }
      }

      // 共享输入：一次性批量行情（池内候选 + 现有持仓，卖出也需要报价）
      const allCodes = Array.from(
        new Set(
          targetIds.flatMap((id) => {
            const g = findGroupById(store.value, id);
            return [...(g?.pool || []).map((p) => p.code), ...(g?.positions || []).map((p) => p.code)];
          })
        )
      );
      const quotesByCode = {};
      try {
        const quotes = await invoke("get_stock_quotes_batch", { codes: allCodes });
        for (const q of Array.isArray(quotes) ? quotes : []) if (q?.code) quotesByCode[q.code] = q;
      } catch {
        /* 行情缺失，各候选跳过 */
      }

      for (const id of targetIds) {
        const group = findGroupById(store.value, id);
        if (!group) continue;
        try {
          const codes = (group.pool || []).map((p) => p.code);
          const namesByCode = Object.fromEntries((group.pool || []).map((p) => [p.code, p.name]));
          const barsByCode = {};
          await mapLimit(codes, 3, async (code) => {
            const bars = await fetchBars(code);
            if (bars.length) barsByCode[code] = bars;
          });
          const { equity } = (() => {
            let mv = 0;
            for (const p of group.positions || []) {
              const px = Number(quotesByCode[p.code]?.price) || Number(p.costPrice) || 0;
              mv += px * nzShares(p.shares);
            }
            return { equity: nzShares(group.cash) + mv };
          })();
          const context = {
            regimeFactor: sentimentInfo.value?.factor ?? 1,
            sectorBoostByCode: Object.fromEntries(codes.map((c) => [c, sectorBoostFor(c)?.boost || 0])),
            benchRet20Pct: benchRet20PctNow(),
          };
          const scored = scoreGroupCandidates({
            strategy: group.strategy,
            codes,
            namesByCode,
            barsByCode,
            quotesByCode,
            context,
          });
          // 先卖出（锁定利润/止损、释放现金），再买入；break 只评分不下单
          const sellPlan = st.state === "break"
            ? { ok: false, reason: "午休只评分，不下单", sells: [], skipped: [], account: group }
            : planAutoSells(group, {
                quotesByCode,
                date: getToday(),
                time: hhmm(),
                session: "continuous",
              });
          const afterSells = sellPlan.account || group;
          // 当日所有自动卖出过的代码都不再买回（含更早几轮扫描），避免同一只来回打
          const autoSoldToday = (afterSells.trades || [])
            .filter((t) => t?.side === "sell" && t.date === getToday() && t.meta?.source === "auto")
            .map((t) => String(t.code));
          const planned = st.state === "break"
            ? { ok: false, reason: "午休只评分，不下单", buys: [], skipped: [], account: afterSells }
            : planAutoBuys(afterSells, {
                candidates: scored.candidates,
                quotesByCode,
                date: getToday(),
                time: hhmm(),
                session: "continuous",
                excludeCodes: Array.from(new Set([...autoSoldToday, ...sellPlan.sells.map((s) => s.code)])),
              });
          const traded = planned.buys.length > 0 || sellPlan.sells.length > 0;
          const status = st.state === "break" ? "scored" : traded ? "ok" : "skipped";
          const nextStore = updateGroup(store.value, id, (g) => ({
            ...g,
            cash: planned.account.cash,
            positions: planned.account.positions,
            trades: planned.account.trades,
            nav: planned.account.nav,
            auto: {
              ...g.auto,
              lastScanAt: startedAt,
              lastScanDate: getToday(),
              scanCount: (g.auto?.scanCount || 0) + 1,
              lastError: "",
              lastResult: {
                date: getToday(),
                at: hhmm(),
                scanned: codes.length,
                candidates: scored.candidates.length,
                bought: planned.buys.length,
                sold: sellPlan.sells.length,
                buyCodes: planned.buys.map((b) => b.code),
                sellCodes: sellPlan.sells.map((s) => s.code),
                skipped: planned.skipped.length,
                sellSkipped: sellPlan.skipped.length,
                reason: planned.reason,
                breakOnly: st.state === "break",
              },
            },
          }));
          store.value = nextStore;
          persist();
          out.push({
            id,
            name: group.name,
            status,
            scanned: codes.length,
            candidates: scored.candidates.length,
            bought: planned.buys.length,
            sold: sellPlan.sells.length,
            summary: summarizeAutoRound(sellPlan, planned),
            equity: Math.round(equity),
          });
        } catch (e) {
          const nextStore = updateGroup(store.value, id, (g) => ({
            ...g,
            auto: { ...g.auto, lastError: String(e?.message || e), lastScanAt: startedAt },
          }));
          store.value = nextStore;
          persist();
          out.push({ id, name: group.name, status: "error", error: String(e?.message || e) });
        }
      }
      return { startedAt, groups: out };
    } finally {
      autoScanBusy = false;
    }
  }

  // ── 账本导入 / 导出 ──────────────────────────────────────
  function exportLedger() {
    return JSON.stringify(
      {
        app: "stock-analysis",
        type: "paper-ledger-v3",
        version: PAPER_STORE_VERSION,
        exportedAt: new Date().toISOString(),
        store: store.value,
      },
      null,
      2
    );
  }

  function importLedger(text) {
    let raw;
    try {
      raw = JSON.parse(String(text || ""));
    } catch {
      return { ok: false, reason: "不是合法的 JSON" };
    }
    const src = raw && typeof raw === "object" && raw.store ? raw.store : raw;
    const next = normalizeStore(src);
    if (!next) return { ok: false, reason: "账本结构不认识（版本不符），已拒绝导入" };
    store.value = next;
    activeGroupId.value = next.activeGroupId;
    persist();
    prices.value = {};
    prevCloses.value = {};
    missingPrices.value = [];
    overnight.value = { loading: false, data: null, error: "" };
    poolScores.value = {};
    return {
      ok: true,
      reason: "",
      counts: {
        groups: next.groups.length,
        positions: next.groups.reduce((s, g) => s + (g.positions?.length || 0), 0),
        trades: next.groups.reduce((s, g) => s + (g.trades?.length || 0), 0),
        nav: next.groups.reduce((s, g) => s + (g.nav?.length || 0), 0),
      },
    };
  }

  // ── 生命周期 ────────────────────────────────────────────
  function updateGlobalConfig(patch) {
    const next = updateGroupConfig(store.value, activeGroup.value.id, patch);
    setStore(next);
  }

  function resetAccount(id = activeGroup.value.id) {
    setStore(resetGroupAccount(store.value, id));
    error.value = "";
    prices.value = {};
    missingPrices.value = [];
    poolScores.value = {};
  }

  function clearAll() {
    try {
      localStorage.removeItem(STORE_KEY);
    } catch {
      /* 忽略 */
    }
    store.value = initFreshStore();
    activeGroupId.value = store.value.activeGroupId;
    persist();
    prices.value = {};
    missingPrices.value = [];
    poolScores.value = {};
  }

  _instance = {
    // 状态
    store,
    groups,
    activeGroup,
    activeGroupId,
    account,
    pool,
    positionRows,
    valuation,
    prices,
    prevCloses,
    missingPrices,
    summary,
    today,
    liveEquity,
    error,
    busy,
    ticket,
    scoreInfo,
    marketStatus,
    tradeSession,
    afterHoursInfo,
    canTrade,
    tradeBlockedReason,
    // 分组 CRUD
    selectGroup,
    createGroup: createGroupEntry,
    deleteGroup,
    renameGroup: renameGroupEntry,
    updateConfig,
    updateStrategy,
    updateAuto,
    // 自选池
    addToPool,
    removeFromPool,
    removeFromPoolBatch,
    replacePool,
    clearPool,
    reloadPool,
    // 行情 / 净值
    refreshStatus,
    refreshPrices,
    refreshNav,
    maybeRecordNav,
    // 自动扫描
    runAutoScan,
    // 日 K / 打分
    fetchBars,
    loadScore,
    loadSentiment,
    loadSectorStrength,
    sectorBoostFor,
    loadPoolScores,
    poolScores,
    poolScoreBusy,
    poolScoreProgress,
    // 情绪 / 题材
    sentiment,
    sentimentInfo,
    sentimentError,
    sentimentLoading,
    sectorStrength,
    sectorError,
    sectorLoading,
    // 短线事件
    ladder,
    ladderInfo,
    ladderError,
    ladderLoading,
    loadLadder,
    auctionFlags,
    auctionError,
    auctionLoading,
    loadAuction,
    auctionOf,
    // 交易
    loadTicket,
    preview,
    buy,
    sell,
    // 复盘
    review,
    overnight,
    loadOvernightReview,
    // 账本
    exportLedger,
    importLedger,
    // 配置 / 生命周期
    updateGlobalConfig,
    resetAccount,
    clearAll,
    ACCOUNT_VERSION,
  };
  return _instance;
}