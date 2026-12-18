/**
 * useMomentumPool — 多周期动量池（250/120/50 日涨幅排名前 10% 交集）
 *
 * 问财旧接口对多个排名条件只生效其中一条，因此三个条件各查一次、全量翻页后本地求交；
 * 每次成功获取后按问财返回的行情截止日落库快照（同一天覆盖），保留最近 50 个快照日。
 */
import { ref, computed } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { queryIwencai, queryIwencaiPage, clearIwencaiCache } from "./iwencaiClient.js";
import { getToday, getMarketStatus } from "../utils/marketTime.js";
import {
  MOMENTUM_CONDITIONS,
  momentumQuestion,
  extractSnapshotDate,
  intersectMomentumResults,
  historySnapshot,
  analyzeMomentumHistory,
} from "../utils/momentumPool.js";

const FULL_PER_PAGE = 500; // render 网关翻页实测上限
/** 会话级自动刷新节流（按本地自然日；盘中取到的快照在收盘后再允许自动补刷一次） */
let autoFetchedOn = "";
let autoFetchedIntraday = false;

/** 单条件全量获取：首屏 ≤100，超出部分走 render 网关按 500/页翻完 */
async function fetchConditionRows(question) {
  const first = await queryIwencai(question, 1, 100);
  if (!first) throw new Error("问财返回为空");
  let rows = Array.isArray(first.datas) ? first.datas : [];
  const total = Math.max(rows.length, Number(first.rowCount) || 0);
  if (total > rows.length) {
    rows = [];
    for (let page = 1; rows.length < total; page++) {
      const res = await queryIwencaiPage(first.context, page, FULL_PER_PAGE);
      const batch = Array.isArray(res?.datas) ? res.datas : [];
      if (!batch.length) break;
      rows.push(...batch);
      if (batch.length < FULL_PER_PAGE) break;
    }
    if (rows.length < total) {
      throw new Error(`问财单条件结果不完整（${rows.length}/${total}）`);
    }
  }
  return { columns: first.columns || [], rows };
}

export function useMomentumPool() {
  const history = ref([]);
  const liveRows = ref(null);
  const liveDate = ref("");
  const selectedDate = ref("");
  const loading = ref(false);
  const error = ref("");
  let requestSeq = 0;

  const availableDates = computed(() => {
    const counts = new Map();
    for (const row of history.value || []) {
      if (!row?.date) continue;
      counts.set(row.date, (counts.get(row.date) || 0) + 1);
    }
    if (Array.isArray(liveRows.value) && liveRows.value.length && liveDate.value) {
      counts.set(liveDate.value, liveRows.value.length);
    }
    return [...counts.entries()]
      .map(([date, count]) => ({ date, count }))
      .sort((a, b) => b.date.localeCompare(a.date));
  });

  const effectiveDate = computed(() => {
    const dates = availableDates.value;
    if (!dates.length) return "";
    if (selectedDate.value && dates.some((d) => d.date === selectedDate.value)) {
      return selectedDate.value;
    }
    return dates[0].date;
  });

  const view = computed(() => {
    const hist = history.value || [];
    const date = effectiveDate.value;
    if (!date) return analyzeMomentumHistory([], hist, liveDate.value);
    const isLive =
      Array.isArray(liveRows.value) && liveRows.value.length && liveDate.value === date;
    if (isLive) return analyzeMomentumHistory(liveRows.value, hist, date);
    const snap = historySnapshot(hist, date);
    return analyzeMomentumHistory(snap.rows, hist, snap.date);
  });

  async function loadHistory() {
    const rows = await invoke("get_momentum_history");
    history.value = Array.isArray(rows) ? rows : [];
  }

  /** 拉取当前三条件交集并落库 */
  async function refresh() {
    const seq = ++requestSeq;
    loading.value = true;
    error.value = "";
    clearIwencaiCache();
    try {
      const results = [];
      for (let i = 0; i < MOMENTUM_CONDITIONS.length; i++) {
        const res = await fetchConditionRows(momentumQuestion(MOMENTUM_CONDITIONS[i], i));
        if (seq !== requestSeq) return;
        results.push(res);
      }
      const date = extractSnapshotDate(results[0].columns) || getToday();
      const rows = intersectMomentumResults(results.map((r) => r.rows));
      if (!rows.length) throw new Error("问财未返回符合条件的股票");
      const items = rows.map((r) => ({ code: r.code, name: r.name, industry: r.industry }));
      await invoke("save_momentum_snapshot", { date, items });
      if (seq !== requestSeq) return;
      const hist = await invoke("get_momentum_history");
      if (seq !== requestSeq) return;
      history.value = Array.isArray(hist) ? hist : [];
      liveRows.value = rows;
      liveDate.value = date;
      autoFetchedOn = getToday();
      const state = getMarketStatus().state;
      autoFetchedIntraday = state === "open" || state === "break";
    } catch (e) {
      if (seq === requestSeq) error.value = String(e?.message || e);
    } finally {
      if (seq === requestSeq) loading.value = false;
    }
  }

  /** 打开弹窗：读本地快照；当天尚未自动刷新则拉一次最新 */
  async function ensureLoaded() {
    try {
      await loadHistory();
    } catch (e) {
      error.value = String(e?.message || e);
      return;
    }
    const status = getMarketStatus().state;
    const needAfterClose = autoFetchedIntraday && status === "post";
    if (autoFetchedOn !== getToday() || needAfterClose) await refresh();
  }

  return {
    view,
    loading,
    error,
    ensureLoaded,
    refresh,
    selectedDate,
    availableDates,
    effectiveDate,
  };
}
