/**
 * useHotSelect — 热榜选股（**单例**，只产候选，不下单）
 *
 * 定位：把 `utils/hotSelect.js` 的纯函数接到「同花顺热榜 + 实时行情 + 日 K + 资金流 + 分时」上。
 * 口径移植自 iblog `PaperSelectionService`：热榜前 N 只做候选池，多因子加权打分，过门槛才算候选。
 * 与 `usePaperAccount.value` 的分工：本文件只做「候选生成」，**不自动下单、不写账户**（PROJECT.md §7.35）。
 *
 * 铁律遵守：
 *   - 单例（§7.12）：多个组件共享同一份 ref
 *   - 失败保留旧数据（§7.16）：接口失败只记 warning，保留上一次结果，不清空
 *   - 缺失数据披露（§7.19/§7.26）：缺因子不补 0 分，写进每只票的 `missing` 与面板级 `warnings`
 *   - 本地日期（§7.13）：一律 `marketTime.getToday()`，禁止 `toISOString()`
 *   - 数值渲染由组件层走 `utils/format.js`，本文件只出数值
 *
 * 预算控制（对齐 iblog）：
 *   - 日 K：复用 `usePaperAccount.fetchBars`（先本地库、不足再走网络）
 *   - 资金流：3 并发，连续失败 3 次熔断
 *   - 分时：只对「加上分时满分就能过门槛」的票拉，最多 15 只（iblog `MAX_VWAP_CHECKS = 15`）
 */
import { computed, ref } from "vue";
import { invoke } from "@tauri-apps/api/core";

import { getFuyaoKey } from "../utils/fuyao.js";
import { getToday } from "../utils/marketTime.js";
import {
  DEFAULT_HOT_SELECT_CONFIG,
  normalizeHotSelectConfig,
  scoreHotCandidate,
  selectCandidates,
} from "../utils/hotSelect.js";
import { usePaperAccount } from "./usePaperAccount.js";

const STORAGE_KEY = "stock-analysis-hot-select";
const STORAGE_VERSION = 1;
/** 分时确认上限（iblog PaperSelectionService.MAX_VWAP_CHECKS）*/
const MAX_VWAP_CHECKS = 15;
/** 资金流连续失败多少次熔断 */
const MONEY_FAIL_LIMIT = 3;
/** 批量取数并发 */
const CONCURRENCY = 3;

const config = ref({ ...DEFAULT_HOT_SELECT_CONFIG });
/** idle | running | done | error */
const status = ref("idle");
const error = ref("");
const progress = ref({ done: 0, total: 0 });
const candidates = ref([]);
const skipped = ref([]);
const scanned = ref(0);
const universe = ref(0);
/** 结果所属交易日；隔日不复活（避免拿昨天的分当今天的候选）*/
const ranDate = ref("");
const savedAt = ref(0);
/** 参数改过但没重跑：UI 要提示「参数已变，请重新选股」*/
const stale = ref(false);
/** 数据缺失/接口失败的披露，不静默补默认值 */
const warnings = ref([]);
const sources = ref(emptySources());

function emptySources() {
  return { hotList: 0, quotes: 0, bars: 0, moneyFlow: 0, moneyFlowFailed: 0, intraday: 0 };
}

function snapshot() {
  return {
    status: status.value,
    error: error.value,
    candidates: candidates.value,
    skipped: skipped.value,
    scanned: scanned.value,
    universe: universe.value,
    ranDate: ranDate.value,
    savedAt: savedAt.value,
    stale: stale.value,
    warnings: warnings.value,
    sources: sources.value,
    progress: progress.value,
  };
}

function readCache() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (!data || data.v !== STORAGE_VERSION) return null;
    return data;
  } catch {
    return null;
  }
}

function persist() {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        v: STORAGE_VERSION,
        date: ranDate.value,
        savedAt: savedAt.value,
        config: config.value,
        candidates: candidates.value,
        skipped: skipped.value,
        scanned: scanned.value,
        universe: universe.value,
        warnings: warnings.value,
        sources: sources.value,
      })
    );
  } catch {
    /* 存储不可用：结果只留在内存 */
  }
}

/**
 * 从 localStorage 恢复上次结果（当日才恢复候选，隔日只恢复参数并标 stale）
 * @returns {boolean} 是否恢复了当日候选
 */
function hydrate() {
  const data = readCache();
  if (!data) return false;
  config.value = normalizeHotSelectConfig(data.config);
  if (data.date && data.date === getToday()) {
    candidates.value = Array.isArray(data.candidates) ? data.candidates : [];
    skipped.value = Array.isArray(data.skipped) ? data.skipped : [];
    scanned.value = Number(data.scanned) || 0;
    universe.value = Number(data.universe) || 0;
    warnings.value = Array.isArray(data.warnings) ? data.warnings : [];
    sources.value = { ...emptySources(), ...(data.sources || {}) };
    ranDate.value = data.date;
    savedAt.value = Number(data.savedAt) || 0;
    status.value = "done";
    stale.value = false;
    return true;
  }
  stale.value = true;
  return false;
}

/** 改参数：只保存参数并标记过期，不自动重跑（重跑由用户点按钮）*/
function saveConfig(next) {
  const norm = normalizeHotSelectConfig(next);
  const changed = JSON.stringify(norm) !== JSON.stringify(config.value);
  config.value = norm;
  if (changed && (candidates.value.length || ranDate.value)) stale.value = true;
  persist();
  return norm;
}

/** 简单并发闸门：固定 worker 数拉取，顺序与输入一致 */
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

/**
 * 批量拉资金流：3 并发；连续失败 3 次熔断（iblog 遇到上游限流会整体跳过）
 * @returns {Promise<Record<string, object>>}
 */
async function loadMoneyFlow(codes) {
  const map = {};
  let failed = 0;
  let consecutive = 0;
  let tripped = false;
  await mapLimit(codes, CONCURRENCY, async (code) => {
    if (tripped) return;
    try {
      const data = await invoke("get_stock_money_flow", { code });
      if (data && typeof data === "object") {
        map[code] = data;
        sources.value.moneyFlow += 1;
        consecutive = 0;
      } else {
        failed += 1;
        consecutive += 1;
      }
    } catch {
      failed += 1;
      consecutive += 1;
      if (consecutive >= MONEY_FAIL_LIMIT) tripped = true;
    }
  });
  sources.value.moneyFlowFailed = failed;
  if (tripped) {
    warnings.value.push(
      `资金流接口连续 ${MONEY_FAIL_LIMIT} 次失败已熔断：${failed} 只票「主力资金」因子按缺失处理（未补 0 分）`
    );
  } else if (failed) {
    warnings.value.push(`资金流接口失败 ${failed} 只：「主力资金」因子按缺失处理（未补 0 分）`);
  }
  return map;
}

/**
 * 只对「加上分时满分（10 分）就能过门槛」的票拉分时，最多 15 只
 * @returns {Promise<Record<string, object>>}
 */
async function loadIntraday(pool, quoteMap, barsByCode, moneyByCode, cfg, sectorBoostByCode, sentimentFactor) {
  const near = [];
  for (const hot of pool) {
    const code = String(hot?.code || "").trim();
    if (!/^\d{6}$/.test(code)) continue;
    if (String(hot?.name || "").toUpperCase().includes("ST")) continue;
    const pre = scoreHotCandidate({
      code,
      name: String(hot?.name || ""),
      hot,
      quote: quoteMap[code] || null,
      bars: barsByCode[code],
      money: moneyByCode[code],
      context: { sectorBoost: sectorBoostByCode[code] || 0, sentimentFactor },
      config: cfg,
    });
    if (!pre.enough || pre.rejected) continue;
    if (pre.score + 10 < cfg.minScore || pre.score >= cfg.minScore) continue;
    near.push(code);
  }
  const picked = near.slice(0, MAX_VWAP_CHECKS);
  if (!picked.length) return {};
  const map = {};
  let failed = 0;
  await mapLimit(picked, CONCURRENCY, async (code) => {
    try {
      const data = await invoke("get_stock_intraday", { code });
      const items = Array.isArray(data?.items) ? data.items : [];
      if (items.length) {
        map[code] = data;
        sources.value.intraday += 1;
      } else {
        failed += 1;
      }
    } catch {
      failed += 1;
    }
  });
  if (failed) {
    warnings.value.push(`分时接口失败/空数据 ${failed} 只：「站上均价线」因子按缺失处理（非交易时段属正常）`);
  }
  return map;
}

/**
 * 跑一次选股
 *
 * @param {{ force?: boolean }} [opts] force=true 忽略当日缓存强制重跑
 * @returns {Promise<object>} snapshot
 */
async function run(opts = {}) {
  const force = !!opts.force;
  if (status.value === "running") return snapshot();
  if (!force && !stale.value && ranDate.value === getToday()) return snapshot();

  const paper = usePaperAccount();
  status.value = "running";
  error.value = "";
  warnings.value = [];
  progress.value = { done: 0, total: 0 };
  sources.value = emptySources();
  candidates.value = [];
  skipped.value = [];
  scanned.value = 0;
  universe.value = 0;

  const cfg = config.value;
  const key = getFuyaoKey();

  try {
    // 1) 热榜候选池
    let hotList = [];
    try {
      const data = await invoke("get_hot_list", { apiKey: key || null });
      hotList = Array.isArray(data?.stock_list) ? data.stock_list : [];
    } catch (e) {
      throw new Error(`热榜接口失败：${String(e?.message || e)}`);
    }
    sources.value.hotList = hotList.length;
    if (!hotList.length) throw new Error("热榜返回空列表，无法选股");
    const pool = hotList.slice(0, cfg.universeSize);
    universe.value = pool.length;

    const codes = pool
      .map((h) => String(h?.code || "").trim())
      .filter((c) => /^\d{6}$/.test(c));

    // 2) 实时行情（一次批量）
    const quoteMap = {};
    try {
      const quotes = await invoke("get_stock_quotes_batch", { codes });
      for (const q of quotes || []) {
        if (q?.code) quoteMap[q.code] = q;
      }
    } catch (e) {
      warnings.value.push(`批量行情失败：量比/换手/市值/涨幅因子按缺失处理（${String(e?.message || e)}）`);
    }
    sources.value.quotes = Object.keys(quoteMap).length;
    if (!sources.value.quotes) {
      warnings.value.push("没有取到任何实时行情：本次只按日 K 打分，分数会显著偏低");
    }

    // 3) 日 K（复用模拟盘缓存：先本地库、不足再网络）
    const barsByCode = {};
    progress.value = { done: 0, total: codes.length };
    await mapLimit(codes, CONCURRENCY, async (code) => {
      const bars = await paper.fetchBars(code);
      if (Array.isArray(bars) && bars.length) {
        barsByCode[code] = bars;
        sources.value.bars += 1;
      }
      progress.value = { done: progress.value.done + 1, total: codes.length };
    });

    // 4) 资金流（3 并发 + 熔断）
    const moneyByCode = await loadMoneyFlow(codes);

    // 5) 题材 + 情绪（没有 Key 就中性，并披露）
    const sectorBoostByCode = {};
    let sentimentFactor = 1;
    if (key) {
      try {
        const info = await paper.loadSentiment();
        if (info && Number.isFinite(Number(info.factor))) sentimentFactor = Number(info.factor);
      } catch (e) {
        warnings.value.push(`市场情绪失败：情绪系数按 1.00 处理（${String(e?.message || e)}）`);
      }
      const sectorRes = await paper.loadSectorStrength(codes);
      if (!sectorRes) {
        warnings.value.push(`题材强度不可用：题材加分按 0 处理（${paper.sectorError?.value || "无数据"}）`);
      } else {
        for (const code of codes) {
          const b = paper.sectorBoostFor(code);
          sectorBoostByCode[code] = b?.available ? Number(b.boost) || 0 : 0;
        }
      }
    } else {
      warnings.value.push("未配置同花顺 API Key：热榜名次/题材/情绪不参与打分（系数按 1.00）");
    }

    // 6) 分时均价线（预算内只拉接近门槛的票）
    const intradayByCode = await loadIntraday(
      pool,
      quoteMap,
      barsByCode,
      moneyByCode,
      cfg,
      sectorBoostByCode,
      sentimentFactor
    );

    // 7) 打分 → 门槛 → 排序截断
    const res = selectCandidates({
      hotList: pool,
      quotes: quoteMap,
      barsByCode,
      moneyByCode,
      intradayByCode,
      context: { sectorBoostByCode, sentimentFactor },
      config: cfg,
    });

    candidates.value = res.candidates.map((c) => Object.assign(c, { quote: quoteMap[c.code] || null }));
    skipped.value = res.skipped;
    scanned.value = res.scanned;
    universe.value = res.universe;
    ranDate.value = getToday();
    savedAt.value = Date.now();
    stale.value = false;
    status.value = "done";
    persist();
    return snapshot();
  } catch (e) {
    status.value = "error";
    error.value = String(e?.message || e);
    // §7.16：失败保留上一次结果（不清空 candidates），只回错误文案
    return snapshot();
  } finally {
    progress.value = { done: progress.value.done, total: progress.value.total };
  }
}

/** 把候选加入模拟盘自选（追加，不覆盖）*/
function addCandidatesToPool(codes) {
  const list = Array.isArray(codes) && codes.length
    ? candidates.value.filter((c) => codes.includes(c.code))
    : candidates.value;
  const items = list.map((c) => ({ code: c.code, name: c.name, source: "hotselect" }));
  return usePaperAccount().addToPool(items);
}

/** 用候选覆盖模拟盘自选（会清掉原有自选，UI 需二次确认）*/
function replacePoolWithCandidates(codes) {
  const list = Array.isArray(codes) && codes.length
    ? candidates.value.filter((c) => codes.includes(c.code))
    : candidates.value;
  const items = list.map((c) => ({ code: c.code, name: c.name, source: "hotselect" }));
  return usePaperAccount().replacePool(items);
}

/** 清空结果（不动自选池）*/
function clear() {
  candidates.value = [];
  skipped.value = [];
  scanned.value = 0;
  universe.value = 0;
  ranDate.value = "";
  savedAt.value = 0;
  stale.value = false;
  warnings.value = [];
  sources.value = emptySources();
  status.value = "idle";
  error.value = "";
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* ignore */
  }
}

const busy = computed(() => status.value === "running");
const disclosure = computed(() => "选股分 ≠ 收益预测；只产生候选，不自动下单。");

export function useHotSelect() {
  if (!ranDate.value && status.value === "idle") hydrate();
  return {
    config,
    status,
    busy,
    error,
    progress,
    candidates,
    skipped,
    scanned,
    universe,
    ranDate,
    savedAt,
    stale,
    warnings,
    sources,
    disclosure,
    run,
    saveConfig,
    hydrate,
    addCandidatesToPool,
    replacePoolWithCandidates,
    clear,
    snapshot,
  };
}
