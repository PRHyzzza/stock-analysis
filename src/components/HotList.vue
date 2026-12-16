<script setup>
import { ref, computed, onMounted, onUnmounted } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { getFuyaoKey } from "../utils/fuyao.js";
import { inferMarket } from "../utils/market";
import { trendClass, fmtPctOrDash } from "../utils/format.js";
import { effectiveInterval, onIntervalModeChange } from "../utils/refreshInterval";

/** 热榜轮询间隔（窗口不可见时由 effectiveInterval 降频） */
const POLL_MS = 60000;

const props = defineProps({
  watchlist: { type: Array, default: () => [] },
});

const emit = defineEmits(["select-stock"]);

const hotList = ref([]);
const loading = ref(false);
const error = ref("");
const selectedCode = ref("");
const selectedTag = ref("");

/** 榜单模式：热榜（综合热度）/ 飙升榜（热度蹿升） */
const mode = ref("hot");
const MODES = [
  { key: "hot", label: "热榜" },
  { key: "sky", label: "飙升" },
];
let loadSeq = 0;

/** 热度排名走势（按需展开，会话内缓存） */
const trendOpen = ref("");
const trendLoading = ref("");
const trendData = ref({});

function switchMode(key) {
  if (mode.value === key) return;
  mode.value = key;
  selectedTag.value = "";
  trendOpen.value = "";
  loadHotList();
}

function sparkPoints(points) {
  const ranks = points.map((p) => p.rank);
  const min = Math.min(...ranks);
  const max = Math.max(...ranks);
  const span = max - min || 1;
  return points
    .map((p, i) => {
      const x = points.length === 1 ? 90 : 2 + (i * 176) / (points.length - 1);
      const y = 4 + ((p.rank - min) / span) * 26;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
}

function trendSummary(points) {
  const first = points[0];
  const last = points[points.length - 1];
  return `第 ${first.rank} 名 → 第 ${last.rank} 名（${points.length} 个交易日）`;
}

async function toggleTrend(item) {
  if (trendOpen.value === item.code) {
    trendOpen.value = "";
    return;
  }
  trendOpen.value = item.code;
  if (trendData.value[item.code]) return;
  trendLoading.value = item.code;
  try {
    const pts = await invoke("get_hot_rank_trend", {
      code: item.code,
      days: 14,
      apiKey: getFuyaoKey(),
    });
    trendData.value = { ...trendData.value, [item.code]: Array.isArray(pts) ? pts : [] };
  } catch {
    trendData.value = { ...trendData.value, [item.code]: [] };
  } finally {
    if (trendLoading.value === item.code) trendLoading.value = "";
  }
}

// 按标签筛选后的列表
const filteredHotList = computed(() => {
  if (!selectedTag.value) return hotList.value;
  return hotList.value.filter((item) =>
    item.tags?.includes(selectedTag.value)
  );
});

function selectTag(tag) {
  selectedTag.value = selectedTag.value === tag ? "" : tag;
}

async function loadHotList() {
  const seq = ++loadSeq;
  loading.value = true;
  error.value = "";
  try {
    const apiKey = getFuyaoKey();
    const data = mode.value === "sky"
      ? await invoke("get_skyrocket_list", { apiKey })
      : await invoke("get_hot_list", { apiKey });
    if (seq !== loadSeq) return;
    hotList.value = data.stock_list || [];
  } catch (e) {
    if (seq !== loadSeq) return;
    error.value = String(e);
    console.error("获取热榜数据失败:", e);
  } finally {
    if (seq === loadSeq) loading.value = false;
  }
}

function selectStock(item) {
  selectedCode.value = item.code;
  // 选中并显示到右侧面板
  // 市场按代码判定（inferMarket），同花顺 market 数值字段不再作为依据
  const stock = {
    code: item.code,
    name: item.name,
    market: marketLabel(item),
    price: 0,
    change: 0,
    changePct: item.rise_and_fall,
    open: 0,
    high: 0,
    low: 0,
    prevClose: 0,
    volume: 0,
    turnover: 0,
    turnoverRate: 0,
    pe: 0,
    amplitude: 0,
  };
  emit("select-stock", stock);
}

function rankChgText(chg) {
  if (chg > 0) return `↑${chg}`;
  if (chg < 0) return `↓${Math.abs(chg)}`;
  return "—";
}

function rankChgClass(chg) {
  if (chg > 0) return "rank-up";
  if (chg < 0) return "rank-down";
  return "rank-flat";
}

function marketLabel(item) {
  return inferMarket(item.code);
}

function isInWatchlist(code) {
  return props.watchlist.some((s) => s.code === code);
}

let refreshTimer;
let unsubscribeIntervalMode = null;

function stopTimer() {
  clearInterval(refreshTimer);
  refreshTimer = null;
}

/** 按当前可见性重建定时器（先清旧定时器，保证只有一份） */
function startTimer() {
  stopTimer();
  refreshTimer = setInterval(loadHotList, effectiveInterval(POLL_MS));
}

onMounted(() => {
  loadHotList();
  startTimer();
  unsubscribeIntervalMode = onIntervalModeChange(startTimer);
});

onUnmounted(() => {
  stopTimer();
  if (unsubscribeIntervalMode) unsubscribeIntervalMode();
});
</script>

<template>
  <div class="hotlist-section">
    <div class="list-header">
      <div class="hot-mode-tabs">
        <button
          v-for="m in MODES"
          :key="m.key"
          class="hot-mode-tab"
          :class="{ active: mode === m.key }"
          @click="switchMode(m.key)"
        >{{ m.label }}</button>
      </div>
      <span v-if="selectedTag" class="tag-filter-indicator" role="button" tabindex="0" @click="selectTag(selectedTag)" @keydown.enter="selectTag(selectedTag)">「{{ selectedTag }}」✕</span>
      <button class="hot-refresh-btn" :class="{ loading }" @click="loadHotList" :disabled="loading">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
          <path d="M2 8a6 6 0 0 1 10.47-4M14 8a6 6 0 0 1-10.47 4" stroke="currentColor" stroke-width="1.5"
            stroke-linecap="round" />
          <path d="M13.5 2v4h-4M2.5 14v-4h4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"
            stroke-linejoin="round" />
        </svg>
      </button>
    </div>

    <div class="stock-list">
      <div v-if="loading" class="hot-loading">
        <span class="hot-spinner"></span>
        <span>加载中...</span>
      </div>

      <div v-else-if="error" class="hot-error">
        <span>{{ error }}</span>
      </div>

      <template v-else>
        <template v-for="item in filteredHotList" :key="item.code">
          <div class="stock-item" :class="{
            active: selectedCode === item.code,
            'in-watchlist': isInWatchlist(item.code),
          }" role="button" tabindex="0" @click="selectStock(item)" @keydown.enter="selectStock(item)">
            <div class="hot-rank-col">
              <span class="hot-rank-num" :class="{ 'rank-top': item.order <= 3 }">{{ item.order }}</span>
            </div>
            <div class="item-left">
              <div class="hot-name-row">
                <span class="item-name">{{ item.name }}</span>
                <span class="item-code">{{ item.code }}</span>
                <span class="hot-market" :class="`market-${marketLabel(item).toLowerCase()}`">{{
                  marketLabel(item) }}</span>
              </div>
              <div class="hot-tags" v-if="item.tags?.length">
                <span class="hot-tag" v-for="tag in item.tags.slice(0, 2)" :key="tag" role="button" tabindex="0"
                  @click.stop="selectTag(tag)" @keydown.enter.stop="selectTag(tag)">{{ tag
                  }}</span>
                <span v-if="item.popularity_tag" class="hot-pop-tag">{{ item.popularity_tag }}</span>
              </div>
            </div>
            <div class="item-right">
              <span class="item-change" :class="trendClass(item.rise_and_fall)">
                {{ fmtPctOrDash(item.rise_and_fall) }}
              </span>
              <span class="hot-rank-chg" :class="rankChgClass(item.hot_rank_chg)">
                {{ rankChgText(item.hot_rank_chg) }}
              </span>
              <button
                class="trend-btn"
                :class="{ active: trendOpen === item.code }"
                title="热度排名走势"
                :aria-label="`${item.name} 热度排名走势`"
                @click.stop="toggleTrend(item)"
              >
                <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
                  <path d="M1.5 10.5L5 6.5L7.5 8.5L12.5 3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
                  <path d="M9.5 3H12.5V6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
                </svg>
              </button>
            </div>
          </div>
          <div v-if="trendOpen === item.code" class="trend-panel" @click.stop>
            <span v-if="trendLoading === item.code" class="trend-hint">加载中...</span>
            <template v-else-if="(trendData[item.code] || []).length >= 2">
              <svg class="trend-spark" viewBox="0 0 180 34" preserveAspectRatio="none" aria-hidden="true">
                <polyline
                  :points="sparkPoints(trendData[item.code])"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.5"
                  vector-effect="non-scaling-stroke"
                />
              </svg>
              <span class="trend-hint">{{ trendSummary(trendData[item.code]) }}</span>
            </template>
            <span v-else class="trend-hint">暂无排名走势</span>
          </div>
        </template>

        <div v-if="filteredHotList.length === 0 && !selectedTag" class="state-block">
          <span class="state-text">暂无数据</span>
        </div>
        <div v-else-if="filteredHotList.length === 0 && selectedTag" class="state-block">
          <span class="state-text">没有匹配「{{ selectedTag }}」的股票</span>
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped>
/* ===== Steep: 热榜 ===== */
.hotlist-section {
  background: var(--card-bg);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-card);
  display: flex;
  flex-direction: column;
  flex: 1;
  overflow: hidden;
}

.list-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 16px 20px 12px;
  border-bottom: 1px solid var(--border-light);
}

/* 窗口较小时压缩热榜列表 */
@media (max-width: 1200px) {
  .list-header {
    padding: 12px 14px;
  }
  .stock-item {
    padding: 10px 14px;
    gap: 6px;
  }
  .hot-rank-num {
    min-width: 20px;
  }
  .item-change {
    font-size: 12px;
    padding: 2px 6px;
    min-width: 48px;
  }
  .hot-rank-chg {
    font-size: 12px;
    min-width: 24px;
  }
  /* 窄窗口：隐藏代码，仅保留名称+涨幅 */
  .item-code {
    display: none;
  }
  .hot-name-row {
    gap: 4px;
  }
}

.hot-mode-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
}

.hot-mode-tab {
  border: none;
  background: transparent;
  padding: 4px 10px;
  border-radius: var(--radius-xs);
  font-size: 14px;
  font-weight: 600;
  color: var(--text-muted);
  cursor: pointer;
  transition: all var(--transition-fast);
}

.hot-mode-tab:hover {
  color: var(--text-primary);
  background: var(--hover-bg);
}

.hot-mode-tab.active {
  color: var(--text-primary);
  background: var(--apricot-wash);
}

.trend-btn {
  width: 22px;
  height: 22px;
  border: none;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  transition: all var(--transition-fast);
}

.trend-btn:hover,
.trend-btn.active {
  color: var(--rust);
  background: var(--apricot-wash);
}

.trend-panel {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 20px 10px 60px;
  border-top: 1px dashed var(--border-light);
  color: var(--rust);
}

.trend-spark {
  width: 180px;
  height: 34px;
  flex-shrink: 0;
}

.trend-hint {
  font-size: 11px;
  color: var(--text-muted);
  white-space: nowrap;
}

.hot-refresh-btn {
  width: 28px;
  height: 28px;
  border: 1px solid var(--border);
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: all var(--transition-fast);
}

.hot-refresh-btn:hover {
  color: var(--ink);
  border-color: var(--ink);
  background: var(--hover-bg);
}

.hot-refresh-btn:active {
  transform: scale(0.96);
}

.hot-refresh-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.hot-refresh-btn.loading svg {
  animation: spin 0.8s linear infinite;
}

.tag-filter-indicator {
  font-size: 12px;
  font-weight: 500;
  color: var(--rust);
  background: var(--apricot-wash);
  padding: 2px 10px;
  border-radius: var(--radius-xs);
  cursor: pointer;
  white-space: nowrap;
  margin-left: auto;
  margin-right: 8px;
  transition: all var(--transition-fast);
}
.tag-filter-indicator:hover {
  background: var(--rust);
  color: var(--white);
}
.tag-filter-indicator:active {
  transform: scale(0.96);
}

.stock-list {
  display: flex;
  flex-direction: column;
  overflow-y: auto;
  flex: 1;
}

.stock-item {
  display: grid;
  grid-template-columns: 32px 1fr auto;
  align-items: center;
  gap: 8px;
  padding: 12px 20px;
  cursor: pointer;
  transition: background var(--transition-fast);
  position: relative;
  outline-offset: -2px;
}

.stock-item:hover {
  background: var(--hover-bg);
}

.stock-item:active {
  background: var(--hover-bg-strong);
}

.stock-item.active {
  background: var(--apricot-wash);
}

.stock-item.in-watchlist {
  background: var(--hover-bg);
}

.stock-item.in-watchlist .item-name {
  color: var(--rust);
}

.stock-item.in-watchlist .hot-rank-num {
  color: var(--rust);
}

.stock-item.in-watchlist.active {
  background: var(--apricot-wash);
}

.stock-item.active::before {
  content: "";
  position: absolute;
  left: 0;
  top: 4px;
  bottom: 4px;
  width: 3px;
  background: var(--rust);
  border-radius: 0 2px 2px 0;
}

.stock-item+.stock-item {
  border-top: 1px solid var(--border-light);
}

/* 排名列 */
.hot-rank-col {
  display: flex;
  align-items: center;
  justify-content: center;
}

.hot-rank-num {
  font-size: 14px;
  font-weight: 700;
  color: var(--text-muted);
  min-width: 24px;
  text-align: center;
}

.hot-rank-num.rank-top {
  color: var(--rust);
  font-size: 15px;
}

/* 名称行 */
.item-left {
  display: flex;
  flex-direction: column;
  gap: 2px;
  overflow: hidden;
  min-width: 0;
}

.hot-name-row {
  display: flex;
  align-items: center;
  gap: 6px;
  overflow: hidden;
}

.item-name {
  font-size: 15px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.item-code {
  font-size: 12px;
  color: var(--text-muted);
  font-weight: 500;
  flex-shrink: 0;
}

.hot-market {
  font-size: 11px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: var(--radius-xs);
  flex-shrink: 0;
}

.market-sh {
  background: var(--sky-wash);
  color: var(--ink);
}

.market-sz {
  background: var(--apricot-wash);
  color: var(--rust);
}

.market-bj {
  background: var(--warn-bg);
  color: var(--warn-ink);
}

.market-hk {
  background: var(--fog);
  color: var(--text-secondary);
}

/* 标签行 */
.hot-tags {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}

.hot-tag {
  font-size: 11px;
  padding: 2px 8px;
  border-radius: var(--radius-xs);
  background: var(--fog);
  color: var(--text-secondary);
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: all var(--transition-fast);
}

.hot-tag:hover {
  background: var(--hover-bg-strong);
  color: var(--text-primary);
}

.hot-tag:active {
  background: var(--active-bg);
}

.hot-pop-tag {
  font-size: 11px;
  padding: 2px 8px;
  border-radius: var(--radius-xs);
  background: var(--apricot-wash);
  color: var(--rust);
  font-weight: 500;
  white-space: nowrap;
}

/* 右侧 */
.item-right {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.item-change {
  font-size: 13px;
  font-weight: 700;
  padding: 3px 10px;
  border-radius: var(--radius-xs);
  min-width: 58px;
  text-align: center;
  font-variant-numeric: tabular-nums;
}

.item-change.up {
  color: var(--red);
  background: var(--red-bg);
}

.item-change.down {
  color: var(--green);
  background: var(--green-bg);
}

/* 排名变化 */
.hot-rank-chg {
  font-size: 13px;
  font-weight: 600;
  min-width: 32px;
  text-align: center;
  font-variant-numeric: tabular-nums;
}

.rank-up {
  color: var(--red);
}

.rank-down {
  color: var(--green);
}

.rank-flat {
  color: var(--text-muted);
}

/* 加载 & 错误：沿用全局 .state-block 口径，仅覆写差异（高度/排列/错误色） */
.hot-loading,
.hot-error {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-height: 200px;
  padding: 24px 20px;
  text-align: center;
  color: var(--text-muted);
  font-size: 13px;
}

.hot-loading {
  flex-direction: row;
}

.hot-error {
  color: var(--danger-ink);
  word-break: break-all;
}

.hot-error::before {
  content: "⚠";
  font-size: 18px;
  line-height: 1;
}

.hot-spinner {
  display: inline-block;
  width: 16px;
  height: 16px;
  border: 2px solid var(--border);
  border-top-color: var(--text-primary);
  border-radius: 50%;
  animation: spin 0.6s linear infinite;
}

</style>
