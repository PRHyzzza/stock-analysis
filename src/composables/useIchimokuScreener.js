/**
 * useIchimokuScreener — 一目均衡表「三役好転」选股（单例）
 *
 * 扫描范围由用户选择：
 *   - `scanDb()`：读**本地历史库**（`kline` 表的日 K），零网络。候选 = 库内日 K ≥78 根的代码；
 *     每只票的数据截止日单独返回，避免把几周前的旧 K 当成今天的形态。
 *   - `scanWatchlist(codes)`：自选池兜底。先读库，不足 78 根再逐只补拉远端日 K（并发 3）；
 *     远端失败但本地 ≥78 根时仍按本地计算，两侧都不足才计入「跳过」。
 *
 * 为什么不逐只联网扫全市场：逐只拉 5,000+ 只需要上千次请求，必然被限流。
 * 候选池来自本地库，可用同花顺全市场日 K dump 一次填满（`syncMarketDump`）。
 *
 * 口径（PROJECT.md §7.39）：
 *   - 三役好転 = 转换线 > 基准线 且 迟行 > 26 根前收盘 且 价格在云上（`threeRolesSeries`）。
 *   - 「刚转」= 当前连续好転段起点在最近 `FRESH_BARS` 根内；起点早于库内首根可比较 K 时
 *     标 `sinceConfirmed=false`，UI 表述为「至少 N 根前」。
 *   - 2/3 满足列「好転间近」，缺哪一项由 UI 写明；1/3 不进入推荐列表。
 *   - 形态描述，不是买卖信号；不轮询、不自动加自选、不下单。
 */
import { ref } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getFuyaoKey } from "../utils/fuyao.js";
import { isACode, isHKCode } from "../utils/market.js";
import { isSTName } from "../utils/stockName.js";
import { ichimoku, ichimokuBias, threeRolesSeries } from "../utils/ichimoku.js";
import {
  buildIndexContext,
  evaluateScreenerFilters,
} from "../utils/screenerFilters.js";

/** 完整成云所需根数：先行带B 52 根 + 前移 26 根 */
export const ICHIMOKU_MIN_BARS = 78;
/** 「刚转」的回看根数 */
export const ICHIMOKU_FRESH_BARS = 5;
/**
 * 本地库单票读取上限。
 * 一目均衡表最新一根的取值只依赖最近 52+26=78 根，140 根足够；
 * 全库 5,500+ 只时没必要把 500 根 × 5,500 的 JSON 全搬进前端。
 */
const DB_KLINE_LIMIT = 140;
/** 自选池补拉远端的并发（与项目其它批量取数一致，避免上游限流） */
const REMOTE_CONCURRENCY = 3;
/** 本地（SQLite 单连接）扫描的并发：IPC 可重叠，SQLite 仍串行 */
const DB_CONCURRENCY = 8;
/**
 * 只为有信号的候选（3/3、2/3、1/3）批量补名称与现价，避免 5,500 只全量拉行情。
 * 需覆盖全部 count>=1，才能按名称把 ST 从「刚转 / 间近」等候选里剔除干净。
 */
const NAME_ENRICH_MAX = 1200;

/** 行业映射本地缓存（7 天）：代码 → { thscode, name }；行业归属变动很慢，避免每次扫描都批量反查 */
const SECTOR_CACHE_KEY = "stock-analysis-sector-map-v1";
const SECTOR_CACHE_TTL = 7 * 24 * 3600 * 1000;
/** 行业指数日 K 内存缓存（同一次会话内复用；按 thscode） */
const sectorIndexBarsCache = new Map();

function readSectorCache() {
  try {
    const raw = JSON.parse(localStorage.getItem(SECTOR_CACHE_KEY) || "null");
    if (raw && raw.map && Date.now() - Number(raw.at || 0) < SECTOR_CACHE_TTL) return raw;
  } catch { /* ignore */ }
  return { at: Date.now(), map: {} };
}

function writeSectorCache(map) {
  try {
    localStorage.setItem(SECTOR_CACHE_KEY, JSON.stringify({ at: Date.now(), map }));
  } catch { /* ignore quota */ }
}

/**
 * 取候选股所属行业指数及日 K 上下文（同花顺；无 Key/失败返回空 Map，由调用方回退上证）
 * - 映射：`get_stock_sectors(kind=industry)` 按 100 只分批，结果本地缓存
 * - 指数日 K：每只行业指数只拉一次（并发 4），失败跳过该行业 → 该股回退上证
 */
async function loadSectorData(codes) {
  const empty = { stockSector: new Map(), contexts: new Map() };
  const apiKey = getFuyaoKey();
  if (!apiKey) return empty;
  const aCodes = [...new Set(codes.filter((c) => isACode(c) && !isHKCode(c)))];
  if (!aCodes.length) return empty;

  const cache = readSectorCache();
  const missing = aCodes.filter((c) => !(c in cache.map));
  if (missing.length) {
    try {
      const res = await invoke("get_stock_sectors", { codes: missing, kind: "industry", apiKey });
      for (const item of Array.isArray(res) ? res : []) {
        const sectors = Array.isArray(item?.sectors) ? item.sectors : [];
        const ind = sectors.find((s) => s.kind === "industry") || sectors[0];
        cache.map[item.code] = ind ? { thscode: ind.thscode, name: ind.name } : null;
      }
      writeSectorCache(cache.map);
    } catch {
      // 行业映射失败不阻断扫描：所有股票回退上证口径
      return empty;
    }
  }

  const stockSector = new Map();
  for (const code of aCodes) {
    const s = cache.map[code];
    if (s?.thscode) stockSector.set(code, s);
  }
  const unique = new Set([...stockSector.values()].map((s) => s.thscode));
  if (!unique.size) return { stockSector, contexts: new Map() };

  const contexts = new Map();
  await mapLimit([...unique], 4, async (thscode) => {
    let bars = sectorIndexBarsCache.get(thscode);
    if (!bars) {
      try {
        const got = await invoke("get_ths_index_kline", {
          thscode,
          limit: DB_KLINE_LIMIT,
          apiKey,
        });
        bars = Array.isArray(got) && got.length ? got : null;
        if (bars) sectorIndexBarsCache.set(thscode, bars);
      } catch {
        bars = null;
      }
    }
    if (bars?.length) contexts.set(thscode, buildIndexContext(bars));
  });
  return { stockSector, contexts };
}

/** 裸码守卫：只接受 6 位 A 股 / 5 位港股，排除库内带 sh/hk 前缀的指数代码 */
function isScanCode(code) {
  const c = String(code ?? "").trim();
  if (!/^\d{5,6}$/.test(c)) return false;
  return isHKCode(c) || isACode(c);
}

/** 并发闸门：固定 worker 数，结果按输入顺序回填 */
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

function errText(e) {
  return String(e?.message || e);
}

/** 单例 */
let _instance = null;

export function useIchimokuScreener() {
  if (_instance) return _instance;

  const results = ref([]);
  const skipped = ref([]);
  const failed = ref([]);
  const scanning = ref(false);
  const progress = ref({ done: 0, total: 0, phase: "" });
  const error = ref("");
  const scannedAt = ref(null);
  const mode = ref("db");
  /** 全市场日 K dump 同步状态（首次约 180MB / 数分钟） */
  const dumpSyncing = ref(false);
  const dumpProgress = ref({ phase: "", done: 0, total: 0 });
  const dumpSummary = ref(null);
  const summary = ref({
    total: 0,
    ready: 0,
    bullish: 0,
    fresh: 0,
    near: 0,
    stExcluded: 0,
    stUnknown: 0,
    qualified: 0,
    qualityFailed: 0,
    qualityFails: {},
    skipped: 0,
    failed: 0,
    latestDate: "",
    oldestDate: "",
    ms: 0,
  });

  /** 扫描代际：重扫/取消/切范围后，旧请求一律丢弃 */
  let scanSeq = 0;

  /** 本地库读日 K */
  async function fetchLocal(code) {
    const bars = await invoke("get_kline_history", {
      code,
      period: "day",
      limit: DB_KLINE_LIMIT,
    });
    return Array.isArray(bars) ? bars : [];
  }

  /** 上证指数日 K：只用于 20 日相对强度；失败返回空数组（该项中性放行） */
  async function fetchIndexBars() {
    try {
      const bars = await invoke("get_kline_history", {
        code: "sh000001",
        period: "day",
        limit: DB_KLINE_LIMIT,
      });
      return Array.isArray(bars) ? bars : [];
    } catch {
      return [];
    }
  }

  /** 远端补拉日 K（腾讯/同花顺），失败向外抛 */
  async function fetchRemote(code) {
    const bars = await invoke("get_stock_kline", {
      code,
      period: "day",
      apiKey: getFuyaoKey() || null,
    });
    return Array.isArray(bars) ? bars : [];
  }

  /** 批量实时行情：只为名称与现价/涨跌，失败整批降级为空（不影响形态计算） */
  async function loadQuoteMap(codes) {
    if (!codes.length) return {};
    try {
      const quotes = await invoke("get_stock_quotes_batch", { codes });
      const map = {};
      for (const q of Array.isArray(quotes) ? quotes : []) {
        if (q?.code) map[q.code] = q;
      }
      return map;
    } catch {
      return {};
    }
  }

  /**
   * 把一只票的日 K 收敛成结果行。
   * 数据不足 / 无法判定时返回 `{ skipped: { code, reason, bars } }`。
   */
  function buildRow(code, bars, quote, nameHint = "", indexContext = null, indexLabel = "") {
    if (!Array.isArray(bars) || bars.length < ICHIMOKU_MIN_BARS) {
      return {
        skipped: {
          code,
          bars: bars?.length || 0,
          reason: `日K ${bars?.length || 0} 根（完整成云需 ≥${ICHIMOKU_MIN_BARS} 根）`,
        },
      };
    }
    const res = ichimoku(bars);
    if (!res.ready) {
      return {
        skipped: { code, bars: bars.length, reason: "云未成形，无法判定三役" },
      };
    }
    const roles = threeRolesSeries(res, ICHIMOKU_FRESH_BARS);
    if (!roles.latest) {
      return {
        skipped: { code, bars: bars.length, reason: "迟行线缺 26 根前收盘参照" },
      };
    }
    const bias = ichimokuBias(res);
    const qualityContext = { amountMultiplier: isHKCode(code) ? null : 100 };
    if (indexContext) qualityContext.index = indexContext;
    if (indexLabel) qualityContext.indexLabel = indexLabel;
    const quality = evaluateScreenerFilters(bars, res, qualityContext);
    const lastBar = bars[bars.length - 1];
    const firstBar = bars[0];
    const sinceBar = roles.bullishSince == null ? null : bars[roles.bullishSince];
    return {
      code,
      name: quote?.name || nameHint || "",
      price: quote?.price ?? res.latest.price,
      changePct: quote?.changePct ?? null,
      bars: bars.length,
      firstDate: firstBar?.date || "",
      lastDate: lastBar?.date || "",
      tenkanAbove: roles.latest.tenkanAbove,
      chikouAbove: roles.latest.chikouAbove,
      aboveCloud: roles.latest.above,
      cloudPosition: roles.latest.position,
      count: roles.latest.count,
      bullish: roles.latest.bullish,
      bearish: roles.latest.bearish,
      fresh: roles.isFresh,
      bullishBarsAgo: roles.bullishBarsAgo,
      sinceConfirmed: roles.sinceConfirmed,
      sinceDate: sinceBar?.date || "",
      bias: bias.verdict,
      biasScore: bias.score,
      quality,
      cloudBullish: res.cloud.bullish,
      cloudUpper: res.cloud.upper,
      cloudLower: res.cloud.lower,
      tenkan: res.latest.tenkan,
      kijun: res.latest.kijun,
    };
  }

  /** 结果排序：好転优先 → 3/3 > 2/3 → 刚转优先 → 综合倾向 → 代码 */
  function sortRows(rows) {
    return [...rows].sort((a, b) => {
      if (a.bullish !== b.bullish) return a.bullish ? -1 : 1;
      if (a.count !== b.count) return b.count - a.count;
      if (a.fresh !== b.fresh) return a.fresh ? -1 : 1;
      if (a.bullish && b.bullish) {
        const aa = a.bullishBarsAgo ?? Number.MAX_SAFE_INTEGER;
        const bb = b.bullishBarsAgo ?? Number.MAX_SAFE_INTEGER;
        if (aa !== bb) return aa - bb;
      }
      // 同档内数据更近的优先（停牌/久未更新的票不排在最前）
      if (a.lastDate !== b.lastDate) return a.lastDate < b.lastDate ? 1 : -1;
      if (a.biasScore !== b.biasScore) return b.biasScore - a.biasScore;
      return String(a.code).localeCompare(String(b.code));
    });
  }

  /** 统一收尾：写结果、汇总日期范围（数据截止日必须如实给到 UI） */
  function finalize(rows, skips, fails, startedAt, scanMode, extra = {}) {
    const stExcluded = Number(extra.stExcluded) || 0;
    const stUnknown = Number(extra.stUnknown) || 0;
    const qualified = rows.filter((r) => r.quality?.pass).length;
    const qualityFails = {};
    for (const r of rows) {
      if (!r.quality?.checks) continue;
      for (const [key, c] of Object.entries(r.quality.checks)) {
        if (c.pass === false) qualityFails[key] = (qualityFails[key] || 0) + 1;
      }
    }
    const dates = rows.map((r) => r.lastDate).filter(Boolean).sort();
    summary.value = {
      // total = 本次扫描到的全部代码；ready = 可判定（含随后因 ST 剔除的）
      total: rows.length + stExcluded + skips.length + fails.length,
      ready: rows.length + stExcluded,
      bullish: rows.filter((r) => r.bullish).length,
      fresh: rows.filter((r) => r.fresh).length,
      near: rows.filter((r) => r.count === 2).length,
      stExcluded,
      stUnknown,
      qualified,
      qualityFailed: rows.length - qualified,
      qualityFails,
      skipped: skips.length,
      failed: fails.length,
      latestDate: dates[dates.length - 1] || "",
      oldestDate: dates[0] || "",
      ms: Date.now() - startedAt,
    };
    results.value = sortRows(rows);
    skipped.value = skips;
    failed.value = fails;
    mode.value = scanMode;
    scannedAt.value = new Date();
  }

  /**
   * 扫描本地历史库（零网络）
   * @param {{nameMap?: object}} [options] 名称兜底（自选股里已有名称时免拉行情）
   */
  async function scanDb(options = {}) {
    if (scanning.value) return;
    const my = ++scanSeq;
    const startedAt = Date.now();
    scanning.value = true;
    error.value = "";
    progress.value = { done: 0, total: 0, phase: "读取本地库" };

    const rows = [];
    const skips = [];
    const fails = [];
    try {
      // 取全部有日 K 的代码（minBars=1），不足 78 根的由前端计入「跳过」并展示；
      // 若在 SQL 层过滤，UI 会报「已扫描 5,535」却看不到被排除的几十只
      const codes = await invoke("get_kline_codes", {
        period: "day",
        minBars: 1,
      });
      if (my !== scanSeq) return;
      progress.value = { done: 0, total: 0, phase: "读取指数日K" };
      const indexBars = await fetchIndexBars();
      if (my !== scanSeq) return;
      const indexContext = buildIndexContext(indexBars);
      const infos = Array.isArray(codes) ? codes : [];
      const seen = new Set();
      const uniq = [];
      const nameHints = {};
      const barCount = {};
      for (const info of infos) {
        const code = String(info?.code || "");
        if (!isScanCode(code) || seen.has(code)) continue;
        seen.add(code);
        uniq.push(code);
        barCount[code] = Number(info?.bars) || 0;
        nameHints[code] = info?.name || options.nameMap?.[code] || "";
      }

      progress.value = { done: 0, total: uniq.length, phase: "读取行业指数" };
      const sectorData = await loadSectorData(uniq);
      if (my !== scanSeq) return;
      progress.value = { done: 0, total: uniq.length, phase: "计算三役" };
      if (!uniq.length) {
        finalize(rows, skips, fails, startedAt, "db");
        return;
      }

      let done = 0;
      await mapLimit(uniq, DB_CONCURRENCY, async (code) => {
        if (my !== scanSeq) return;
        // 根数不足：不必读库，直接按跳过披露
        if (barCount[code] < ICHIMOKU_MIN_BARS) {
          skips.push({
            code,
            bars: barCount[code],
            reason: `日K ${barCount[code]} 根（完整成云需 ≥${ICHIMOKU_MIN_BARS} 根）`,
          });
          done += 1;
          progress.value = { done, total: uniq.length, phase: "计算三役" };
          return;
        }
        let bars;
        try {
          bars = await fetchLocal(code);
        } catch (e) {
          fails.push({ code, reason: `读取本地库失败: ${errText(e)}` });
          done += 1;
          progress.value = { done, total: uniq.length, phase: "计算三役" };
          return;
        }
        if (my !== scanSeq) return;
        // 相对强度优先对比所属行业指数；行业指数取不到时回退上证
        const sec = sectorData.stockSector.get(code);
        const secCtx = sec ? sectorData.contexts.get(sec.thscode) : null;
        const built = buildRow(
          code,
          bars,
          null,
          nameHints[code] || "",
          secCtx || indexContext,
          secCtx ? sec.name : "上证指数"
        );
        if (built.skipped) skips.push(built.skipped);
        else rows.push(built);
        done += 1;
        progress.value = { done, total: uniq.length, phase: "计算三役" };
      });
      if (my !== scanSeq) return;
      // 只给候选（3/3 与 2/3）批量补名称/现价：全量 5,500 只会产生上百次请求
      const candidates = sortRows(rows)
        .filter((r) => r.count >= 1)
        .slice(0, NAME_ENRICH_MAX);
      progress.value = { done: uniq.length, total: uniq.length, phase: "补充候选名称" };
      const quoteMap = await loadQuoteMap(candidates.map((r) => r.code));
      if (my !== scanSeq) return;
      const merged = rows.map((r) => {
        const q = quoteMap[r.code];
        return q
          ? {
              ...r,
              name: q.name || r.name,
              price: q.price ?? r.price,
              changePct: q.changePct ?? r.changePct,
            }
          : r;
      });
      // ST 按名称剔除：只剔除拿到名称且明确是 ST 的；未取到名称的候选如实计数
      const kept = merged.filter((r) => !isSTName(r.name));
      const stExcluded = merged.length - kept.length;
      const stUnknown = kept.filter((r) => r.count >= 1 && !r.name).length;
      finalize(kept, skips, fails, startedAt, "db", { stExcluded, stUnknown });
    } catch (e) {
      if (my === scanSeq) {
        error.value = `本地历史库读取失败：${errText(e)}。可改用「扫描自选池」联网取数。`;
      }
    } finally {
      if (my === scanSeq) scanning.value = false;
    }
  }

  /**
   * 扫描自选池：本地优先，不足 78 根再补拉远端（并发 3）
   * @param {Array<{code:string,name?:string}>|string[]} stocks 自选股或代码数组
   */
  async function scanWatchlist(stocks) {
    if (scanning.value) return;
    const list = (Array.isArray(stocks) ? stocks : [])
      .map((s) => (typeof s === "string" ? { code: s, name: "" } : s))
      .map((s) => ({ code: String(s?.code || "").trim(), name: String(s?.name || "") }))
      .filter((s) => isScanCode(s.code));

    const my = ++scanSeq;
    const startedAt = Date.now();
    scanning.value = true;
    error.value = "";
    progress.value = { done: 0, total: list.length, phase: "读取自选日K" };

    const rows = [];
    const skips = [];
    const fails = [];
    let done = 0;
    try {
      if (!list.length) {
        finalize(rows, skips, fails, startedAt, "watchlist");
        return;
      }

      progress.value = { done: 0, total: list.length, phase: "读取指数日K" };
      const indexBars = await fetchIndexBars();
      if (my !== scanSeq) return;
      const indexContext = buildIndexContext(indexBars);
      progress.value = { done: 0, total: list.length, phase: "读取行业指数" };
      const sectorData = await loadSectorData(list.map((s) => s.code));
      if (my !== scanSeq) return;
      progress.value = { done: 0, total: list.length, phase: "读取自选日K" };

      await mapLimit(list, REMOTE_CONCURRENCY, async (item) => {
        if (my !== scanSeq) return null;
        const { code, name } = item;
        let bars = [];
        let localError = "";
        try {
          bars = await fetchLocal(code);
        } catch (e) {
          localError = errText(e);
        }
        if (my !== scanSeq) return null;

        // 本地不足 78 根：补拉远端（远端返回也含最新日K，足够覆盖成云需求）
        if (bars.length < ICHIMOKU_MIN_BARS) {
          try {
            const remote = await fetchRemote(code);
            if (my !== scanSeq) return null;
            if (remote.length > bars.length) bars = remote;
          } catch (e) {
            if (my !== scanSeq) return null;
            if (bars.length < ICHIMOKU_MIN_BARS) {
              fails.push({
                code,
                reason: `本地 ${bars.length} 根${localError ? `（${localError}）` : ""}，远端失败: ${errText(e)}`,
              });
              done += 1;
              progress.value = { done, total: list.length, phase: "读取自选日K" };
              return null;
            }
          }
        }

        const sec = sectorData.stockSector.get(code);
        const secCtx = sec ? sectorData.contexts.get(sec.thscode) : null;
        const built = buildRow(
          code,
          bars,
          null,
          name,
          secCtx || indexContext,
          secCtx ? sec.name : "上证指数"
        );
        if (built.skipped) skips.push(built.skipped);
        else rows.push(built);
        done += 1;
        progress.value = { done, total: list.length, phase: "读取自选日K" };
        return built;
      });

      if (my !== scanSeq) return;
      // 自选页通常已有实时行情；仍补一次名称/现价，失败静默
      const quoteMap = await loadQuoteMap(list.map((s) => s.code));
      if (my !== scanSeq) return;
      const merged = rows.map((r) => {
        const q = quoteMap[r.code];
        return q
          ? {
              ...r,
              name: q.name || r.name,
              price: q.price ?? r.price,
              changePct: q.changePct ?? r.changePct,
            }
          : r;
      });
      const kept = merged.filter((r) => !isSTName(r.name));
      const stExcluded = merged.length - kept.length;
      const stUnknown = kept.filter((r) => r.count >= 1 && !r.name).length;
      finalize(kept, skips, fails, startedAt, "watchlist", { stExcluded, stUnknown });
    } catch (e) {
      if (my === scanSeq) error.value = `自选池扫描失败：${errText(e)}`;
    } finally {
      if (my === scanSeq) scanning.value = false;
    }
  }

  /** 取消当前扫描（弹窗关闭或重扫前调用；旧结果保持不动） */
  function cancel() {
    scanSeq += 1;
    scanning.value = false;
  }

  /**
   * 同步同花顺全市场日 K dump（约 180MB），前复权后写入本地历史库。
   * 同步期间旧扫描结果作废：库内容已变，留着会误导。
   */
  async function syncMarketDump() {
    if (dumpSyncing.value || scanning.value) return;
    const key = getFuyaoKey();
    if (!key) {
      error.value = "未配置同花顺 API Key，请先在「设置」里填写";
      return;
    }
    dumpSyncing.value = true;
    dumpSummary.value = null;
    error.value = "";
    dumpProgress.value = { phase: "download", done: 0, total: 0 };
    let unlisten = null;
    try {
      unlisten = await listen("market-dump-progress", (event) => {
        const p = event.payload || {};
        dumpProgress.value = { phase: p.phase || "", done: p.done || 0, total: p.total || 0 };
      });
      const res = await invoke("sync_market_dump", { apiKey: key });
      dumpSummary.value = res;
      results.value = [];
      skipped.value = [];
      failed.value = [];
      scannedAt.value = null;
    } catch (e) {
      error.value = `全市场日K同步失败：${errText(e)}`;
    } finally {
      dumpSyncing.value = false;
      if (unlisten) unlisten();
    }
  }

  _instance = {
    results,
    skipped,
    failed,
    scanning,
    progress,
    error,
    scannedAt,
    mode,
    summary,
    dumpSyncing,
    dumpProgress,
    dumpSummary,
    scanDb,
    scanWatchlist,
    syncMarketDump,
    cancel,
  };
  return _instance;
}