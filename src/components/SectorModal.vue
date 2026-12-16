<script setup>
/**
 * SectorModal.vue — 板块行情
 *
 * 入口：顶部指数栏「板块」按钮。
 * 左侧板块列表（行业/概念/地域/特色，按涨跌幅/成交额排序 + 搜索）；
 * 右侧所选板块详情：指数近 60 日走势 + 成分股实时行情（按涨跌幅降序）。
 * 点击成分股联动主窗口选中并关闭弹窗。
 */
import { ref, reactive, computed, watch } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { getFuyaoKey } from "../utils/fuyao.js";
import { useSectorBoard, SECTOR_KINDS } from "../composables/useSectorBoard.js";
import { inferMarket, isHKCode } from "../utils/market.js";
import { fmtNum, fmtPctOrDash, trendClass } from "../utils/format.js";
import { ichimokuCellState, ICHIMOKU_KLINE_LIMIT } from "../utils/ichimokuState.js";

const props = defineProps({
  show: { type: Boolean, default: false },
  focusStock: { type: Object, default: null },
});
const emit = defineEmits(["close", "select-stock"]);

const { kind, items, loading, error, load, setKind } = useSectorBoard();

const query = ref("");
const sortMode = ref("change_desc");
const selected = ref(null);

const constituents = ref([]);
const membersLoading = ref(false);
const membersError = ref("");
const klineBars = ref([]);
let detailSeq = 0;
let focusSeq = 0;

/** 成分股一目状态（本地历史库日K，口径同问财一目列） */
const ichStatus = reactive({});

function ichOf(m) {
  return ichStatus[m.code];
}
function ichClass(m) {
  const s = ichOf(m);
  return s ? `ich-${s.state}` : "ich-loading";
}
function ichLabel(m) {
  return ichOf(m)?.label ?? "…";
}
function ichTitle(m) {
  return ichOf(m)?.title || "读取本地日K…";
}

async function loadConstituentIchimoku(codes, seq) {
  for (const key of Object.keys(ichStatus)) delete ichStatus[key];
  if (!codes.length) return;
  for (const code of codes) {
    ichStatus[code] = { state: "loading", label: "…", title: "读取本地日K…" };
  }
  let cursor = 0;
  const workers = Array.from({ length: Math.min(8, codes.length) }, async () => {
    while (cursor < codes.length) {
      const code = codes[cursor++];
      try {
        const bars = await invoke("get_kline_history", {
          code,
          period: "day",
          limit: ICHIMOKU_KLINE_LIMIT,
        });
        if (seq !== detailSeq) return;
        ichStatus[code] = ichimokuCellState(bars);
      } catch (e) {
        if (seq !== detailSeq) return;
        ichStatus[code] = { state: "nodata", label: "—", title: `读取本地日K失败：${e}` };
      }
    }
  });
  await Promise.all(workers);
}

async function resolveFocusSector(stock) {
  const code = stock?.code;
  if (!code || isHKCode(code)) return null;
  const apiKey = getFuyaoKey();
  if (!apiKey) return null;
  try {
    const list = await invoke("get_stock_sectors", { codes: [code], kind: null, apiKey });
    const sectors = Array.isArray(list) && list[0]?.sectors ? list[0].sectors : [];
    return sectors.find((s) => s.kind === "industry") || sectors[0] || null;
  } catch {
    return null;
  }
}

const SORTS = [
  { key: "change_desc", label: "涨幅" },
  { key: "change_asc", label: "跌幅" },
  { key: "turnover", label: "成交额" },
  { key: "inflow", label: "流入" },
  { key: "volume_ratio", label: "量比" },
  { key: "limit_up", label: "涨停" },
];

function descNum(a, b) {
  const va = Number.isFinite(a) ? a : -Infinity;
  const vb = Number.isFinite(b) ? b : -Infinity;
  return va === vb ? 0 : vb - va;
}

const sortedItems = computed(() => {
  const q = query.value.trim().toLowerCase();
  const list = (items.value || []).filter((it) => !q || String(it.name || "").toLowerCase().includes(q));
  const arr = [...list];
  if (sortMode.value === "change_asc") arr.sort((a, b) => (a.changePct ?? 0) - (b.changePct ?? 0));
  else if (sortMode.value === "turnover") arr.sort((a, b) => (b.turnover ?? 0) - (a.turnover ?? 0));
  else if (sortMode.value === "inflow") arr.sort((a, b) => descNum(a.mainNetInflow, b.mainNetInflow));
  else if (sortMode.value === "volume_ratio") arr.sort((a, b) => descNum(a.volumeRatio, b.volumeRatio));
  else if (sortMode.value === "limit_up") arr.sort((a, b) => descNum(a.limitUpCount, b.limitUpCount));
  else arr.sort((a, b) => (b.changePct ?? 0) - (a.changePct ?? 0));
  return arr;
});

const klineView = computed(() => {
  const bars = klineBars.value;
  if (!Array.isArray(bars) || bars.length < 2) return null;
  const closes = bars.map((b) => Number(b.close)).filter((n) => Number.isFinite(n));
  if (closes.length < 2) return null;
  const min = Math.min(...closes);
  const max = Math.max(...closes);
  const span = max - min || 1;
  const points = closes
    .map((c, i) => {
      const x = (i / (closes.length - 1)) * 300;
      const y = 64 - ((c - min) / span) * 58;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  const first = closes[0];
  const last = closes[closes.length - 1];
  return {
    points,
    days: closes.length,
    changePct: first > 0 ? ((last - first) / first) * 100 : null,
  };
});

function fmtAmount(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return "--";
  if (n >= 1e8) return `${(n / 1e8).toFixed(2)} 亿`;
  if (n >= 1e4) return `${(n / 1e4).toFixed(0)} 万`;
  return n.toFixed(0);
}

function constTurnover(q) {
  if (!q || !Number.isFinite(q.turnover) || q.turnover <= 0) return "--";
  return fmtAmount(q.turnover * 1e4);
}

function fmtInflow(v) {
  if (!Number.isFinite(v)) return "--";
  const abs = Math.abs(v);
  const sign = v > 0 ? "+" : v < 0 ? "-" : "";
  if (abs >= 1e8) return `${sign}${(abs / 1e8).toFixed(2)}亿`;
  if (abs >= 1e4) return `${sign}${(abs / 1e4).toFixed(0)}万`;
  return `${sign}${abs.toFixed(0)}`;
}

function signClass(v) {
  if (!Number.isFinite(v) || v === 0) return "";
  return v > 0 ? "up" : "down";
}

function fmtVolumeRatio(v) {
  return Number.isFinite(v) && v > 0 ? v.toFixed(2) : "--";
}

function fmtLimitUp(v) {
  return Number.isFinite(v) ? String(v) : "--";
}

function amplitude(s) {
  if (!s || !s.prevClose || s.prevClose <= 0 || !s.high || !s.low) return "--";
  return `${(((s.high - s.low) / s.prevClose) * 100).toFixed(2)}%`;
}

function switchSort(key) {
  sortMode.value = sortMode.value === key ? (key === "change_desc" ? "change_asc" : "change_desc") : key;
}

async function loadDetail(item) {
  const seq = ++detailSeq;
  selected.value = item || null;
  constituents.value = [];
  membersError.value = "";
  klineBars.value = [];
  for (const key of Object.keys(ichStatus)) delete ichStatus[key];
  if (!item?.thscode) return;
  const apiKey = getFuyaoKey();
  if (!apiKey) return;

  membersLoading.value = true;
  try {
    const list = await invoke("get_sector_constituents", { thscode: item.thscode, apiKey });
    if (seq !== detailSeq) return;
    const members = Array.isArray(list) ? list : [];
    if (members.length) {
      const codes = members.map((m) => m.code);
      let quotes = [];
      try {
        quotes = await invoke("get_stock_quotes_batch", { codes });
      } catch {
        // 行情失败仍展示成分股名称
      }
      if (seq !== detailSeq) return;
      const qmap = new Map((Array.isArray(quotes) ? quotes : []).map((q) => [q.code, q]));
      constituents.value = members
        .map((m) => ({ ...m, quote: qmap.get(m.code) || null }))
        .sort((a, b) => (b.quote?.changePct ?? -Infinity) - (a.quote?.changePct ?? -Infinity));
      loadConstituentIchimoku(constituents.value.map((m) => m.code), seq);
    }
  } catch (e) {
    if (seq === detailSeq) membersError.value = String(e?.message || e);
  } finally {
    if (seq === detailSeq) membersLoading.value = false;
  }

  invoke("get_ths_index_kline", { thscode: item.thscode, limit: 60, apiKey })
    .then((bars) => {
      if (seq === detailSeq) klineBars.value = Array.isArray(bars) ? bars : [];
    })
    .catch(() => {
      if (seq === detailSeq) klineBars.value = [];
    });
}

function pickStock(m) {
  emit("select-stock", { code: m.code, name: m.name, market: inferMarket(m.code) });
}

async function refresh() {
  const list = await load(true);
  const current = selected.value
    ? list.find((it) => it.thscode === selected.value.thscode)
    : null;
  const next = current || sortedItems.value[0] || null;
  if (next) loadDetail(next);
}

async function switchKind(k) {
  if (kind.value === k) return;
  focusSeq++;
  selected.value = null;
  constituents.value = [];
  klineBars.value = [];
  await setKind(k);
  if (props.show && sortedItems.value.length) loadDetail(sortedItems.value[0]);
}

watch(
  () => props.show,
  async (show) => {
    if (!show) return;
    const seq = ++focusSeq;
    query.value = "";
    selected.value = null;
    if (props.focusStock?.code) {
      const sector = await resolveFocusSector(props.focusStock);
      if (seq !== focusSeq || !props.show) return;
      if (sector) {
        if (kind.value !== sector.kind) await setKind(sector.kind);
        else await load();
        if (seq !== focusSeq) return;
        const item = items.value.find((it) => it.thscode === sector.thscode) || sortedItems.value[0];
        if (item) loadDetail(item);
        return;
      }
    }
    await load();
    if (seq !== focusSeq) return;
    if (!selected.value && sortedItems.value.length) loadDetail(sortedItems.value[0]);
  }
);
</script>

<template>
  <Teleport to="body">
    <div v-if="show" class="modal-overlay" @click.self="emit('close')">
      <div class="modal-container sector-container">
        <div class="modal-header">
          <div class="modal-header-left">
            <span class="modal-title">板块行情</span>
          </div>
          <div class="modal-header-actions">
            <button class="refresh-btn" :disabled="loading" @click="refresh">刷新</button>
            <button class="modal-close" title="关闭" @click="emit('close')">
              <svg width="18" height="18" viewBox="0 0 18 18" fill="none">
                <path d="M4 4L14 14M14 4L4 14" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
              </svg>
            </button>
          </div>
        </div>

        <div class="modal-body sector-body">
          <div class="sector-toolbar">
            <div class="sector-kinds" role="tablist" aria-label="板块类型">
              <button
                v-for="k in SECTOR_KINDS"
                :key="k.key"
                class="kind-tab"
                :class="{ active: kind === k.key }"
                role="tab"
                :aria-selected="kind === k.key"
                @click="switchKind(k.key)"
              >{{ k.label }}</button>
            </div>
            <input
              v-model="query"
              class="sector-search"
              type="search"
              placeholder="搜索板块"
              aria-label="搜索板块"
            />
            <div class="sector-sorts" role="group" aria-label="排序">
              <button
                v-for="s in SORTS"
                :key="s.key"
                class="sort-btn"
                :class="{ active: sortMode === s.key }"
                @click="switchSort(s.key)"
              >{{ s.label }}</button>
            </div>
          </div>

          <div v-if="error" class="error-banner sector-error">
            <span class="error-icon">!</span>
            <span class="error-text">{{ error }}</span>
          </div>

          <div class="sector-layout">
            <div class="sector-list">
              <div v-if="loading && !items.length" class="state-block">
                <span class="state-text">加载板块行情…</span>
              </div>
              <template v-else>
                <button
                  v-for="item in sortedItems"
                  :key="item.thscode"
                  class="sector-row"
                  :class="{ active: selected?.thscode === item.thscode }"
                  @click="loadDetail(item)"
                >
                  <span class="sector-row-top">
                    <span class="sector-name">{{ item.name }}</span>
                    <span class="sector-pct" :class="trendClass(item.changePct)">
                      {{ item.lastPrice > 0 ? fmtPctOrDash(item.changePct) : "--" }}
                    </span>
                  </span>
                  <span class="sector-row-meta">
                    <span class="meta-item">成交 <b>{{ fmtAmount(item.turnover) }}</b></span>
                    <span class="meta-item">流入 <b :class="signClass(item.mainNetInflow)">{{ fmtInflow(item.mainNetInflow) }}</b></span>
                    <span class="meta-item">量比 <b>{{ fmtVolumeRatio(item.volumeRatio) }}</b></span>
                    <span class="meta-item">涨停 <b :class="item.limitUpCount > 0 ? 'up' : ''">{{ fmtLimitUp(item.limitUpCount) }}</b></span>
                  </span>
                </button>
                <div v-if="!sortedItems.length" class="state-block">
                  <span class="state-text">{{ query ? "没有匹配的板块" : "暂无板块数据" }}</span>
                </div>
              </template>
            </div>

            <div class="sector-detail">
              <div v-if="!selected" class="state-block sector-detail-empty">
                <span class="state-text">选择板块查看详情</span>
              </div>
              <template v-else>
                <div class="detail-head">
                  <div class="detail-title">
                    <h3>{{ selected.name }}</h3>
                    <span class="detail-code">{{ selected.thscode }}</span>
                  </div>
                  <div class="detail-quote">
                    <span class="detail-last">{{ fmtNum(selected.lastPrice) }}</span>
                    <span class="detail-pct" :class="trendClass(selected.changePct)">
                      {{ selected.lastPrice > 0 ? fmtPctOrDash(selected.changePct) : "--" }}
                    </span>
                  </div>
                </div>

                <div class="detail-grid">
                  <span>今开 <b>{{ fmtNum(selected.open) }}</b></span>
                  <span>最高 <b>{{ fmtNum(selected.high) }}</b></span>
                  <span>最低 <b>{{ fmtNum(selected.low) }}</b></span>
                  <span>昨收 <b>{{ fmtNum(selected.prevClose) }}</b></span>
                  <span>成交额 <b>{{ fmtAmount(selected.turnover) }}</b></span>
                  <span>振幅 <b>{{ amplitude(selected) }}</b></span>
                  <span>主力净流入 <b :class="signClass(selected.mainNetInflow)">{{ fmtInflow(selected.mainNetInflow) }}</b></span>
                  <span>量比 <b>{{ fmtVolumeRatio(selected.volumeRatio) }}</b></span>
                  <span>涨停 <b :class="selected.limitUpCount > 0 ? 'up' : ''">{{ fmtLimitUp(selected.limitUpCount) }}</b></span>
                </div>

                <div v-if="klineView" class="detail-spark" :class="trendClass(klineView.changePct)">
                  <svg viewBox="0 0 300 70" preserveAspectRatio="none" aria-hidden="true">
                    <polyline
                      :points="klineView.points"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="1.5"
                      vector-effect="non-scaling-stroke"
                    />
                  </svg>
                  <span class="spark-note">{{ klineView.days }}日 {{ fmtPctOrDash(klineView.changePct) }}</span>
                </div>

                <div class="const-head">
                  <span class="const-title">成分股</span>
                  <span v-if="constituents.length" class="const-count">{{ constituents.length }} 只</span>
                </div>

                <div v-if="membersLoading" class="state-block members-state">
                  <span class="state-text">加载成分股…</span>
                </div>
                <div v-else-if="membersError" class="state-block members-state is-error">
                  <span class="state-text">{{ membersError }}</span>
                </div>
                <div v-else-if="!constituents.length" class="state-block members-state">
                  <span class="state-text">暂无成分股</span>
                </div>
                <div v-else class="const-list">
                  <div class="const-row const-row--head">
                    <span>股票</span>
                    <span class="num">现价</span>
                    <span class="num">涨跌幅</span>
                    <span class="num">成交额</span>
                    <span class="num">换手</span>
                    <span class="num ich-cell">一目</span>
                  </div>
                  <button
                    v-for="m in constituents"
                    :key="m.code"
                    class="const-row const-row--item"
                    @click="pickStock(m)"
                  >
                    <span class="const-name">
                      <span class="const-label">{{ m.name || m.code }}</span>
                      <span class="const-code">{{ m.code }}</span>
                    </span>
                    <span class="num">{{ m.quote ? fmtNum(m.quote.price) : "--" }}</span>
                    <span class="num" :class="trendClass(m.quote?.changePct)">
                      {{ m.quote ? fmtPctOrDash(m.quote.changePct) : "--" }}
                    </span>
                    <span class="num">{{ constTurnover(m.quote) }}</span>
                    <span class="num">{{ m.quote?.turnoverRate != null ? m.quote.turnoverRate.toFixed(2) + "%" : "--" }}</span>
                    <span class="num ich-cell" :class="ichClass(m)" :title="ichTitle(m)">{{ ichLabel(m) }}</span>
                  </button>
                </div>
              </template>
            </div>
          </div>
          <div class="sector-foot">流入：东财行业/概念板块主力净流入（按名称匹配，未匹配显示 --）· 量比：同花顺指数成交量 / 近 5 日均量（盘中按已开盘时间折算）· 涨停：当日涨停池成分股数 · 一目：成分股本地日K三役（不足 78 根显示 —，可在「一目」同步全市场日K）</div>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
@import "../assets/modal.css";

.sector-container {
  width: 1120px;
  max-width: 96vw;
  height: 86vh;
  max-height: 86vh;
}

.refresh-btn {
  border: none;
  background: transparent;
  color: var(--text-secondary);
  font-size: 12px;
  padding: 5px 10px;
  border-radius: var(--radius-full);
  cursor: pointer;
}
.refresh-btn:hover:not(:disabled) {
  background: var(--hover-bg);
  color: var(--text-primary);
}
.refresh-btn:disabled {
  opacity: 0.5;
  cursor: default;
}

.sector-body {
  background: var(--bg);
  overflow: hidden;
}

.sector-toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 18px;
  background: var(--card-bg);
  border-bottom: 1px solid var(--border-light);
  flex-shrink: 0;
}

.sector-kinds {
  display: flex;
  gap: 2px;
  padding: 2px;
  background: var(--fog);
  border-radius: var(--radius-full);
}

.kind-tab {
  border: none;
  background: transparent;
  padding: 4px 12px;
  border-radius: var(--radius-full);
  font-size: 12px;
  font-weight: 500;
  color: var(--text-secondary);
  cursor: pointer;
  transition: all var(--transition-fast);
}
.kind-tab:hover {
  color: var(--text-primary);
}
.kind-tab.active {
  background: var(--card-bg);
  color: var(--text-primary);
  box-shadow: var(--shadow-control);
}

.sector-search {
  flex: 1;
  min-width: 0;
  height: 28px;
  padding: 0 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-full);
  background: var(--card-bg);
  font-family: inherit;
  font-size: 12px;
  color: var(--text-primary);
  outline: none;
}
.sector-search:focus {
  border-color: var(--ink);
}
.sector-search::placeholder {
  color: var(--text-muted);
}

.sector-sorts {
  display: flex;
  gap: 2px;
}

.sort-btn {
  border: none;
  background: transparent;
  padding: 4px 9px;
  border-radius: var(--radius-xs);
  font-size: 12px;
  color: var(--text-muted);
  cursor: pointer;
  transition: all var(--transition-fast);
}
.sort-btn:hover {
  color: var(--text-primary);
  background: var(--hover-bg);
}
.sort-btn.active {
  color: var(--rust);
  background: var(--apricot-wash);
  font-weight: 600;
}

.sector-error {
  margin: 10px 18px 0;
}

.sector-layout {
  flex: 1;
  display: flex;
  min-height: 0;
  padding: 14px 18px 10px;
  gap: 14px;
}

.sector-foot {
  padding: 0 18px 10px;
  font-size: 11px;
  color: var(--text-muted);
  flex-shrink: 0;
}

.sector-list {
  width: 360px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  background: var(--card-bg);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  overflow-y: auto;
}

.sector-row {
  display: flex;
  flex-direction: column;
  gap: 5px;
  width: 100%;
  padding: 9px 12px;
  border: none;
  border-top: 1px solid var(--border-light);
  background: transparent;
  font-family: inherit;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
  transition: background var(--transition-fast);
}
.sector-row:first-child {
  border-top: none;
}
.sector-row:hover {
  background: var(--hover-bg);
}
.sector-row.active {
  background: var(--apricot-wash);
}
.sector-row.active .sector-name {
  color: var(--rust);
  font-weight: 600;
}

.sector-row-top {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}

.sector-name {
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sector-pct {
  flex-shrink: 0;
  text-align: right;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.sector-row-meta {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  font-size: 11px;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.meta-item b {
  font-weight: 600;
  color: var(--text-primary);
}
.meta-item b.up {
  color: var(--red);
}
.meta-item b.down {
  color: var(--green);
}

.sector-detail {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  background: var(--card-bg);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  padding: 16px 18px;
  overflow: hidden;
}

.sector-detail-empty {
  flex: 1;
}

.detail-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
}

.detail-title {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}

.detail-title h3 {
  font-size: 18px;
  font-weight: 700;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.detail-code {
  font-size: 11px;
  color: var(--text-muted);
  white-space: nowrap;
}

.detail-quote {
  display: flex;
  align-items: baseline;
  gap: 8px;
  flex-shrink: 0;
}

.detail-last {
  font-size: 20px;
  font-weight: 700;
  color: var(--text-primary);
  font-variant-numeric: tabular-nums;
}

.detail-pct {
  font-size: 14px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.detail-grid {
  display: grid;
  grid-template-columns: repeat(6, 1fr);
  gap: 6px;
  margin-top: 10px;
  font-size: 11px;
  color: var(--text-muted);
}
.detail-grid b {
  display: block;
  margin-top: 2px;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-primary);
  font-variant-numeric: tabular-nums;
}
.detail-grid b.up {
  color: var(--red);
}
.detail-grid b.down {
  color: var(--green);
}

.detail-spark {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 10px;
  height: 44px;
  padding: 6px 10px;
  background: var(--fog);
  border-radius: var(--radius-sm);
}
.detail-spark svg {
  flex: 1;
  height: 34px;
  min-width: 0;
}
.spark-note {
  font-size: 11px;
  color: var(--text-secondary);
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.const-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin: 14px 0 8px;
  flex-shrink: 0;
}
.const-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
}
.const-count {
  font-size: 11px;
  color: var(--text-muted);
}

.members-state {
  flex: 1;
  min-height: 120px;
}

.const-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  border: 1px solid var(--border-light);
  border-radius: var(--radius-sm);
}

.const-row {
  display: grid;
  grid-template-columns: 1fr 56px 64px 70px 46px 82px;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 7px 10px;
  border: none;
  border-top: 1px solid var(--border-light);
  background: transparent;
  font-family: inherit;
  font-size: 12px;
  text-align: left;
}

.const-row--head {
  position: sticky;
  top: 0;
  z-index: 1;
  border-top: none;
  background: var(--fog);
  font-size: 11px;
  color: var(--text-muted);
}

.const-row--item {
  cursor: pointer;
  color: var(--text-primary);
  transition: background var(--transition-fast);
}
.const-row--item:hover {
  background: var(--hover-bg);
}

.const-row .num {
  text-align: right;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.const-row .ich-cell {
  text-align: center;
  font-size: 11px;
  color: var(--text-muted);
}
.const-row .ich-cell.ich-bullish {
  color: var(--rust);
  font-weight: 600;
}
.const-row .ich-cell.ich-near {
  color: var(--text-secondary);
  font-weight: 500;
}
.const-row .ich-cell.ich-loading {
  opacity: 0.6;
}

.const-name {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
}
.const-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.const-code {
  font-size: 11px;
  color: var(--text-muted);
  flex-shrink: 0;
}

@media (max-width: 820px) {
  .sector-list {
    width: 240px;
  }
  .detail-grid {
    grid-template-columns: repeat(3, 1fr);
  }
  .const-row {
    grid-template-columns: 1fr 44px 50px 54px 36px 72px;
    gap: 4px;
  }
}
</style>
