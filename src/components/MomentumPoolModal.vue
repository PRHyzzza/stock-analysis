<script setup>
/**
 * MomentumPoolModal.vue — 多周期动量池
 *
 * 条件：过去 250 / 120 / 50 日涨幅均排名前 10%（问财拆分查询后本地求交）。
 * 数据：useMomentumPool 拉取最新并落库，展示行业分布（对比昨日）、新进/退出、连续在榜天数。
 */
import { ref, computed, watch } from "vue";
import { useMomentumPool } from "../composables/useMomentumPool.js";
import { fmtNum, fmtPctOrDash, trendClass } from "../utils/format.js";
import {
  VOLUME_SHRINK_MAX_RATIO,
  VOLUME_BREAKOUT_MIN_RATIO,
  TURNOVER_MIN_PCT,
  TURNOVER_MAX_PCT,
  buildMomentumAiPrompt,
} from "../utils/momentumPool.js";

const props = defineProps({
  show: { type: Boolean, default: false },
});
const emit = defineEmits(["close", "select-stock", "ai-analyze"]);

const PAGE_SIZE = 50;
const {
  view,
  loading,
  error,
  ensureLoaded,
  refresh,
  selectedDate,
  availableDates,
  effectiveDate,
} = useMomentumPool();

const isLatest = computed(
  () => availableDates.value.length > 0 && effectiveDate.value === availableDates.value[0].date
);

const mode = ref("all");
const industryFilter = ref("");
const activeTech = ref([]);
const page = ref(1);
const aiSent = ref(false);

const tabs = computed(() => [
  { key: "all", label: "全部", count: view.value.todayCount },
  { key: "new", label: "新进", count: view.value.newCount },
  { key: "exit", label: "退出", count: view.value.exitCount },
]);

const techFilters = computed(() => {
  const stocks = view.value.stocks;
  const defs = [
    ["ma", "贴线", (s) => Boolean(s.maSignal?.kind), "最新价在 MA5、MA10 上方且贴近或回踩均线", ""],
    ["kdj", "KDJ金叉", (s) => Boolean(s.kdjSignal?.goldenCross), "KDJ 金叉：K 线上穿 D 线", "kdj"],
    ["macd", "MACD金叉", (s) => Boolean(s.macdSignal?.goldenCross), "MACD 金叉：DIF 上穿 DEA（零轴上方显示水上金叉）", ""],
    ["maCross", "MA金叉", (s) => Boolean(s.maCrossSignal?.goldenCross), "MA5 上穿 MA10", ""],
    ["shrink", "缩量回踩", (s) => Boolean(s.shrinkPullback), `回踩 MA5/MA10 且量比 < ${VOLUME_SHRINK_MAX_RATIO}`, ""],
    ["breakout", "放量突破", (s) => Boolean(s.volumeBreakout), `站上 MA5/MA10、上涨且量比 >= ${VOLUME_BREAKOUT_MIN_RATIO}`, ""],
    ["rsi", "RSI回升", (s) => Boolean(s.rsiSignal?.rebound), "RSI6 从 30 下方上穿，或 30~50 区间重新向上", ""],
    ["volume", "量能", (s) => Boolean(s.volumeActive), `量比 >= 1 且换手率 ${TURNOVER_MIN_PCT}%~${TURNOVER_MAX_PCT}%`, ""],
  ];
  return defs.map(([key, label, test, title, tone]) => ({
    key,
    label,
    test,
    title,
    tone,
    count: stocks.filter(test).length,
  }));
});

const sourceStocks = computed(() => {
  if (mode.value === "exit") return view.value.exitedStocks;
  if (mode.value === "new") return view.value.stocks.filter((s) => s.isNew);
  return view.value.stocks;
});

const filteredStocks = computed(() => {
  let list = sourceStocks.value;
  if (industryFilter.value) list = list.filter((s) => s.industry === industryFilter.value);
  if (activeTech.value.length) {
    const active = techFilters.value.filter((f) => activeTech.value.includes(f.key));
    list = list.filter((s) => active.every((f) => f.test(s)));
  }
  return list;
});

const totalPages = computed(() => Math.max(1, Math.ceil(filteredStocks.value.length / PAGE_SIZE)));
const pagedStocks = computed(() =>
  filteredStocks.value.slice((page.value - 1) * PAGE_SIZE, page.value * PAGE_SIZE)
);

const maxIndustryCount = computed(() =>
  Math.max(1, ...view.value.industryStats.map((i) => i.todayCount || 0))
);

watch(
  () => props.show,
  (show) => {
    if (!show) return;
    mode.value = "all";
    industryFilter.value = "";
    activeTech.value = [];
    selectedDate.value = "";
    aiSent.value = false;
    page.value = 1;
    ensureLoaded();
  }
);
watch([mode, industryFilter, activeTech], () => {
  page.value = 1;
});
watch(effectiveDate, () => {
  activeTech.value = [];
  aiSent.value = false;
  page.value = 1;
});
watch(totalPages, (n) => {
  if (page.value > n) page.value = n;
});

function setMode(key) {
  if (key === "exit") activeTech.value = [];
  mode.value = key;
}
function toggleTech(key) {
  activeTech.value = activeTech.value.includes(key)
    ? activeTech.value.filter((k) => k !== key)
    : [...activeTech.value, key];
}
function toggleIndustry(name) {
  industryFilter.value = industryFilter.value === name ? "" : name;
}
function deltaText(d) {
  if (d == null) return "—";
  return d > 0 ? `+${d}` : String(d);
}
function deltaClass(d) {
  if (d == null || d === 0) return "";
  return d > 0 ? "is-pos" : "is-neg";
}
function statusOf(s) {
  if (s.exited) return "退出";
  if (s.isNew) return "新进";
  return "在榜";
}
function statusClass(s) {
  if (s.exited) return "tag-exit";
  if (s.isNew) return "tag-new";
  return "tag-hold";
}
function chooseStock(s) {
  if (!s?.code) return;
  emit("select-stock", { code: s.code, name: s.name });
}
function activeFilterText() {
  const parts = [];
  if (mode.value === "new") parts.push("仅新进");
  if (industryFilter.value) parts.push(`行业=${industryFilter.value}`);
  const tech = techFilters.value
    .filter((f) => activeTech.value.includes(f.key))
    .map((f) => f.label);
  if (tech.length) parts.push(`技术=${tech.join("+")}`);
  return parts.join("，");
}
function sendToAi() {
  if (mode.value === "exit" || !filteredStocks.value.length) return;
  emit("ai-analyze", {
    prompt: buildMomentumAiPrompt({
      date: effectiveDate.value,
      prevDate: view.value.prevDate,
      poolTotal: view.value.todayCount,
      stocks: filteredStocks.value,
      industryStats: view.value.industryStats,
      concentration: view.value.concentration,
      filters: activeFilterText(),
    }),
  });
  aiSent.value = true;
  setTimeout(() => { aiSent.value = false; }, 3000);
}
function maTagClass(s) {
  return s?.kind === "pullback" ? "ma-pullback" : "ma-near";
}
function maTitle(s) {
  if (!s || s.ma5 == null || s.ma10 == null) return "";
  return `MA5 ${s.ma5.toFixed(2)}（+${s.dist5.toFixed(2)}%） · MA10 ${s.ma10.toFixed(2)}（+${s.dist10.toFixed(2)}%）`;
}
function kdjTitle(s) {
  if (!s) return "";
  const f = (v) => (v == null ? "--" : v.toFixed(2));
  return `K ${f(s.k)} / D ${f(s.d)} · 昨K ${f(s.prevK)} / 昨D ${f(s.prevD)}`;
}
function fmt2(v) {
  return v == null || !Number.isFinite(Number(v)) ? "--" : Number(v).toFixed(2);
}
function macdTitle(s) {
  if (!s) return "";
  return `DIF ${fmt2(s.diff)} / DEA ${fmt2(s.dea)} · 昨DIF ${fmt2(s.prevDiff)} / 昨DEA ${fmt2(s.prevDea)}`;
}
function maCrossTitle(s) {
  if (!s) return "";
  return `MA5 ${fmt2(s.ma5)} / MA10 ${fmt2(s.ma10)} · 昨MA5 ${fmt2(s.prevMa5)} / 昨MA10 ${fmt2(s.prevMa10)}`;
}
function rsiTitle(s) {
  if (!s) return "";
  return `RSI6 ${fmt2(s.rsi)} · 昨日 ${fmt2(s.prevRsi)}`;
}
function volumeTitle(s) {
  if (!s) return "";
  return `量比 ${fmt2(s.volumeRatio)} · 换手率 ${fmt2(s.turnover)}%`;
}
function hasTech(s) {
  return Boolean(
    s.maSignal?.label ||
      s.shrinkPullback ||
      s.volumeBreakout ||
      s.kdjSignal?.goldenCross ||
      s.macdSignal?.goldenCross ||
      s.maCrossSignal?.goldenCross ||
      s.rsiSignal?.rebound
  );
}
function sparkHeights(trend) {
  const arr = Array.isArray(trend) ? trend : [];
  const max = Math.max(1, ...arr);
  return arr.map((v) => Math.max(2, Math.round(((Number(v) || 0) / max) * 14)));
}
function trendTitle(it) {
  const span = (arr) => (Array.isArray(arr) && arr.length ? `${arr[0]}→${arr[arr.length - 1]}` : "--");
  return `近5日 ${span(it.trend5)} · 近10日 ${span(it.trend10)}`;
}
</script>

<template>
  <Teleport to="body">
    <div v-if="show" class="modal-overlay" @click.self="emit('close')">
      <div class="modal-container momentum-container">
        <div class="modal-header momentum-header">
          <div class="modal-header-left">
            <span class="title-mark" aria-hidden="true">
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
                <path d="M2 12.5L6 8l2.5 2 4.5-5.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
                <path d="M10.5 4.5H13V7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
              </svg>
            </span>
            <span class="modal-title">多周期动量</span>
            <span class="condition-tag">250 / 120 / 50 日涨幅排名前10%</span>
          </div>
          <div class="modal-header-actions">
            <div v-if="availableDates.length" class="date-nav">
              <select
                class="date-select"
                :value="effectiveDate"
                aria-label="快照日期"
                @change="selectedDate = $event.target.value"
              >
                <option v-for="(d, idx) in availableDates" :key="d.date" :value="d.date">
                  {{ d.date }} · {{ d.count }}只{{ idx === 0 ? " · 最新" : "" }}
                </option>
              </select>
              <span class="history-days">历史 {{ view.historyDays }} 天</span>
            </div>
            <button
              class="ai-pick-btn"
              :class="{ sent: aiSent }"
              :disabled="mode === 'exit' || !filteredStocks.length"
              :title="mode === 'exit' ? '退出列表不可用于 AI 选股' : '把当前候选股、技术信号、流通市值与行业分布发给 AI，短期弹性优先选出 5 只'"
              @click="sendToAi"
            >
              <svg v-if="!aiSent" width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <path d="M12 2L14.09 8.26L20 9.27L15.5 13.97L16.82 20L12 16.77L7.18 20L8.5 13.97L4 9.27L9.91 8.26L12 2Z" fill="currentColor" stroke="currentColor" stroke-width="0.5" />
              </svg>
              {{ aiSent ? "✓ 已发送 AI" : "AI 选5只" }}
            </button>
            <button class="refresh-btn" :disabled="loading" @click="refresh">
              {{ loading ? "获取中…" : "刷新" }}
            </button>
            <button class="modal-close" title="关闭" @click="emit('close')">
              <svg width="18" height="18" viewBox="0 0 18 18" fill="none">
                <path
                  d="M4 4L14 14M14 4L4 14"
                  stroke="currentColor"
                  stroke-width="1.8"
                  stroke-linecap="round"
                />
              </svg>
            </button>
          </div>
        </div>

        <div class="modal-body momentum-body">
          <div v-if="error" class="error-banner">
            <span class="error-icon">!</span>
            <span class="error-text">{{ error }}</span>
          </div>

          <div v-if="loading && !view.todayCount" class="state-block state-card">
            <span class="loading-ring" aria-hidden="true" />
            <span class="state-text">正在获取多周期动量池…</span>
          </div>

          <div v-else-if="!view.todayCount" class="state-block state-card">
            <svg class="empty-mark" width="36" height="36" viewBox="0 0 36 36" fill="none" aria-hidden="true">
              <path d="M5 27L13 18l6 5 9-12" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
              <path d="M23 11h6v6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
            <span class="state-text">暂无快照数据</span>
          </div>

          <template v-else>
            <div class="summary-row">
              <div class="stat stat-hero">
                <span class="stat-label">今日入选</span>
                <span class="stat-value">{{ view.todayCount }}</span>
              </div>
              <div class="stat stat-new">
                <span class="stat-label">新进</span>
                <span class="stat-value" :class="{ 'is-empty': !view.hasPrev }">{{ view.hasPrev ? "+" + view.newCount : "—" }}</span>
              </div>
              <div class="stat stat-exit">
                <span class="stat-label">退出</span>
                <span class="stat-value" :class="{ 'is-empty': !view.hasPrev }">{{ view.hasPrev ? view.exitCount : "—" }}</span>
              </div>
              <div class="stat stat-industry">
                <span class="stat-label">行业</span>
                <span class="stat-value">{{ view.industryStats.length }}</span>
              </div>
              <div class="summary-note">
                <span class="note-pill">{{ view.hasPrev ? `对比 ${view.prevDate}` : "首日快照" }}</span>
              </div>
            </div>

            <div class="content-grid">
              <aside class="industry-panel">
                <div class="industry-head">
                  <span>行业分布</span>
                  <span class="ind-head-center">近5日</span>
                  <span />
                  <span class="ind-head-right">较昨日</span>
                </div>
                <div class="industry-overview">
                  <span>前3行业 <strong>{{ view.concentration.top3Pct }}%</strong></span>
                  <span>最大 {{ view.concentration.topIndustry || "—" }} <strong>{{ view.concentration.top1Pct }}%</strong></span>
                </div>
                <div class="industry-list">
                  <button
                    class="industry-row"
                    :class="{ active: !industryFilter }"
                    @click="industryFilter = ''"
                  >
                    <span class="ind-main">
                      <span class="ind-name">全部行业</span>
                      <span class="ind-meta" />
                    </span>
                    <span class="ind-spark" aria-hidden="true" />
                    <span class="ind-count">{{ view.todayCount }}</span>
                    <span class="ind-delta">{{ deltaText(null) }}</span>
                  </button>
                  <button
                    v-for="it in view.industryStats"
                    :key="it.industry"
                    class="industry-row"
                    :class="{ active: industryFilter === it.industry }"
                    @click="toggleIndustry(it.industry)"
                  >
                    <span
                      class="ind-bar"
                      :style="{ width: Math.max(4, Math.round((it.todayCount / maxIndustryCount) * 100)) + '%' }"
                    />
                    <span class="ind-main">
                      <span class="ind-name" :title="it.industry">{{ it.industry }}</span>
                      <span class="ind-meta">
                        <span v-if="it.newCount" class="ind-new">新{{ it.newCount }}</span>
                        <span v-if="it.exitCount" class="ind-exit">退{{ it.exitCount }}</span>
                        <span
                          v-if="it.streakDays"
                          class="ind-streak"
                          :class="it.streakDays > 0 ? 'is-up' : 'is-down'"
                        >{{ it.streakDays > 0 ? `连增${it.streakDays}日` : `连减${-it.streakDays}日` }}</span>
                      </span>
                    </span>
                    <span
                      class="ind-spark"
                      :title="it.trend5.length > 1 ? trendTitle(it) : ''"
                      aria-hidden="true"
                    >
                      <template v-if="it.trend5.length > 1">
                        <i
                          v-for="(h, idx) in sparkHeights(it.trend5)"
                          :key="idx"
                          :class="{ current: idx === it.trend5.length - 1 }"
                          :style="{ height: h + 'px' }"
                        />
                      </template>
                    </span>
                    <span class="ind-count">{{ it.todayCount }}</span>
                    <span class="ind-delta" :class="deltaClass(it.delta)">{{ deltaText(it.delta) }}</span>
                  </button>
                </div>
              </aside>

              <section class="stock-panel">
                <div class="table-toolbar">
                  <div class="toolbar-top">
                    <div class="mode-tabs" role="group" aria-label="状态筛选">
                      <button
                        v-for="tab in tabs"
                        :key="tab.key"
                        class="mode-tab"
                        :class="{ active: mode === tab.key }"
                        @click="setMode(tab.key)"
                      >
                        {{ tab.label }}<span class="tab-count">{{ tab.count }}</span>
                      </button>
                    </div>
                    <span class="page-count">共 {{ filteredStocks.length }} 只</span>
                  </div>
                  <div class="tech-filters" role="group" aria-label="技术信号筛选">
                    <button
                      v-for="f in techFilters"
                      :key="f.key"
                      class="ma-toggle"
                      :class="[
                        { active: activeTech.includes(f.key) },
                        f.tone === 'kdj' ? 'kdj-toggle' : '',
                      ]"
                      :disabled="mode === 'exit' || !isLatest"
                      :title="f.title"
                      :aria-pressed="activeTech.includes(f.key)"
                      @click="toggleTech(f.key)"
                    >
                      {{ f.label }}<span class="tab-count">{{ f.count }}</span>
                    </button>
                  </div>
                </div>

                <div class="table-scroll">
                  <table class="pool-table">
                    <thead>
                      <tr>
                        <th>代码</th>
                        <th>名称</th>
                        <th>行业</th>
                        <th>连续在榜</th>
                        <th>技术</th>
                        <th>状态</th>
                        <th class="num">最新价</th>
                        <th class="num">涨跌幅</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr
                        v-for="s in pagedStocks"
                        :key="s.code"
                        class="stock-row"
                        role="button"
                        tabindex="0"
                        @click="chooseStock(s)"
                        @keydown.enter="chooseStock(s)"
                      >
                        <td class="cell-code">{{ s.code }}</td>
                        <td class="cell-name">{{ s.name }}</td>
                        <td class="cell-industry" :title="s.industry">
                          <span class="industry-tag">{{ s.industry }}</span>
                        </td>
                        <td class="cell-days">
                          <span class="days-num">{{ s.inDays }}</span><span class="days-unit">天</span>
                        </td>
                        <td class="cell-ma">
                          <div class="tech-tags">
                            <span
                              v-if="s.maSignal?.label"
                              class="ma-tag"
                              :class="maTagClass(s.maSignal)"
                              :title="maTitle(s.maSignal)"
                            >{{ s.maSignal.label }}</span>
                            <span
                              v-if="s.shrinkPullback"
                              class="ma-tag shrink-tag"
                              :title="volumeTitle(s)"
                            >缩量回踩</span>
                            <span
                              v-if="s.volumeBreakout"
                              class="ma-tag breakout-tag"
                              :title="volumeTitle(s)"
                            >放量突破</span>
                            <span
                              v-if="s.kdjSignal?.goldenCross"
                              class="ma-tag kdj-tag"
                              :title="kdjTitle(s.kdjSignal)"
                            >KDJ金叉</span>
                            <span
                              v-if="s.macdSignal?.goldenCross"
                              class="ma-tag macd-tag"
                              :title="macdTitle(s.macdSignal)"
                            >{{ s.macdSignal.waterAbove ? "MACD水上金叉" : "MACD金叉" }}</span>
                            <span
                              v-if="s.maCrossSignal?.goldenCross"
                              class="ma-tag ma-cross-tag"
                              :title="maCrossTitle(s.maCrossSignal)"
                            >MA5/10金叉</span>
                            <span
                              v-if="s.rsiSignal?.rebound"
                              class="ma-tag rsi-tag"
                              :title="rsiTitle(s.rsiSignal)"
                            >RSI回升</span>
                            <span v-if="!hasTech(s)" class="ma-none">—</span>
                          </div>
                        </td>
                        <td>
                          <span class="status-tag" :class="statusClass(s)">{{ statusOf(s) }}</span>
                        </td>
                        <td class="num quota" :class="trendClass(s.changePct)">{{ fmtNum(s.price, 2) }}</td>
                        <td class="num quota" :class="trendClass(s.changePct)">{{ fmtPctOrDash(s.changePct) }}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>

                <div v-if="totalPages > 1" class="pager">
                  <button :disabled="page <= 1" @click="page--">上一页</button>
                  <span class="pager-info">{{ page }} / {{ totalPages }}</span>
                  <button :disabled="page >= totalPages" @click="page++">下一页</button>
                </div>
              </section>
            </div>
          </template>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
@import "../assets/modal.css";

.momentum-container {
  width: 1160px;
  max-width: 95vw;
  max-height: 90vh;
  border: 1px solid var(--border-light);
}

.momentum-header {
  padding: 16px 22px;
  background: linear-gradient(180deg, var(--white), var(--fog));
}

.title-mark {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border-radius: 10px;
  background: var(--apricot-wash);
  color: var(--rust);
  flex-shrink: 0;
}

.condition-tag {
  font-size: 11px;
  font-weight: 600;
  color: var(--rust);
  background: var(--card-bg);
  border: 1px solid var(--apricot-wash);
  padding: 2px 10px;
  border-radius: var(--radius-full);
  white-space: nowrap;
}

.date-nav {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-right: 4px;
}
.date-select {
  height: 28px;
  padding: 0 8px;
  border: 1px solid var(--border-light);
  border-radius: var(--radius-full);
  background: var(--card-bg);
  color: var(--text-secondary);
  font-family: inherit;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  transition: border-color var(--transition-fast), color var(--transition-fast);
}
.date-select:hover {
  border-color: var(--rust);
  color: var(--text-primary);
}
.date-select:focus-visible {
  outline: 2px solid var(--focus-ring-color);
  outline-offset: 1px;
}
.history-days {
  font-size: 11px;
  color: var(--text-muted);
  white-space: nowrap;
}

.ai-pick-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 12px;
  border: 1px solid var(--rust);
  border-radius: var(--radius-full);
  background: var(--apricot-wash);
  color: var(--rust);
  font-family: inherit;
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
  transition: background var(--transition-fast), color var(--transition-fast), border-color var(--transition-fast);
}
.ai-pick-btn:hover:not(:disabled) {
  background: var(--rust);
  color: var(--white);
}
.ai-pick-btn:disabled {
  opacity: 0.45;
  cursor: default;
}
.ai-pick-btn.sent {
  border-color: var(--success-edge);
  background: var(--success-wash);
  color: var(--green);
}

.refresh-btn {
  border: 1px solid var(--border-light);
  background: var(--card-bg);
  color: var(--text-secondary);
  font-size: 12px;
  padding: 5px 12px;
  border-radius: var(--radius-full);
  cursor: pointer;
  transition: background var(--transition-fast), color var(--transition-fast), border-color var(--transition-fast);
}
.refresh-btn:hover:not(:disabled) {
  background: var(--apricot-wash);
  border-color: transparent;
  color: var(--rust);
}
.refresh-btn:disabled {
  opacity: 0.5;
  cursor: default;
}

.momentum-body {
  display: flex;
  flex-direction: column;
  min-height: 0;
  padding: 16px 20px 20px;
  gap: 14px;
  background: var(--bg);
}

.state-card {
  flex: 1;
  min-height: 300px;
  border: 1px dashed var(--border);
  border-radius: var(--radius-md);
  background: var(--card-bg);
}

.loading-ring {
  width: 28px;
  height: 28px;
  border-radius: 50%;
  border: 2px solid var(--border-light);
  border-top-color: var(--rust);
  animation: spin 0.8s linear infinite;
}

.empty-mark {
  color: var(--dove);
}

.summary-row {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr)) auto;
  gap: 10px;
  align-items: stretch;
  flex-shrink: 0;
}

.stat {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 12px 14px 11px;
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  background: var(--card-bg);
  overflow: hidden;
}
.stat-label {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  color: var(--text-muted);
  letter-spacing: 0.02em;
}
.stat-label::before {
  content: "";
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--dove);
}
.stat-hero {
  border-color: transparent;
  background: linear-gradient(135deg, var(--apricot-wash) 0%, var(--card-bg) 78%);
}
.stat-hero .stat-label::before,
.stat-new .stat-label::before {
  background: var(--rust);
}
.stat-value {
  font-size: 24px;
  font-weight: 700;
  line-height: 1.05;
  letter-spacing: -0.02em;
  color: var(--text-primary);
  font-variant-numeric: tabular-nums;
}
.stat-hero .stat-value,
.stat-new .stat-value {
  color: var(--rust);
}
.stat-value.is-empty {
  color: var(--dove);
}
.summary-note {
  display: flex;
  align-items: center;
  justify-content: flex-end;
}
.note-pill {
  font-size: 11px;
  color: var(--text-muted);
  background: var(--card-bg);
  border: 1px solid var(--border-light);
  padding: 6px 11px;
  border-radius: var(--radius-full);
  white-space: nowrap;
}

.content-grid {
  display: grid;
  grid-template-columns: 310px minmax(0, 1fr);
  gap: 14px;
  flex: 1;
  min-height: 0;
}

.industry-panel {
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  background: var(--card-bg);
}

.industry-head {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 36px auto 38px;
  align-items: center;
  gap: 8px;
  padding: 12px 17px 4px;
  background: var(--card-bg);
  font-size: 11px;
  color: var(--text-muted);
  letter-spacing: 0.02em;
  flex-shrink: 0;
}
.ind-head-center {
  font-size: 10px;
  text-align: center;
}
.ind-head-right {
  text-align: right;
}

.industry-overview {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 12px;
  padding: 0 14px 9px;
  border-bottom: 1px solid var(--border-light);
  font-size: 11px;
  color: var(--text-muted);
  flex-shrink: 0;
}
.industry-overview strong {
  color: var(--text-secondary);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.industry-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 6px 8px 10px;
}

.industry-row {
  position: relative;
  display: grid;
  grid-template-columns: minmax(0, 1fr) 36px auto 38px;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 46px;
  padding: 6px 9px;
  border: none;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--text-secondary);
  font-family: inherit;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
  flex-shrink: 0;
  overflow: hidden;
  transition: background var(--transition-fast), color var(--transition-fast);
}
.industry-row + .industry-row {
  margin-top: 2px;
}
.industry-row:hover {
  background: var(--hover-bg);
  color: var(--text-primary);
}
.industry-row:active {
  background: var(--active-bg);
}
.industry-row.active {
  background: var(--apricot-wash);
  color: var(--rust);
  font-weight: 600;
}
.ind-bar {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  border-radius: var(--radius-xs);
  background: linear-gradient(90deg, var(--rust-wash-strong), transparent);
  pointer-events: none;
  z-index: 0;
}
.industry-row.active .ind-bar {
  background: transparent;
}
.industry-row > span:not(.ind-bar) {
  position: relative;
  z-index: 1;
}
.ind-main {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.ind-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ind-meta {
  display: flex;
  align-items: center;
  gap: 5px;
  min-height: 13px;
  overflow: hidden;
  font-size: 10px;
  color: var(--text-muted);
  white-space: nowrap;
}
.ind-new {
  color: var(--rust);
  font-weight: 600;
}
.ind-streak {
  color: var(--text-secondary);
}
.ind-streak.is-up {
  color: var(--rust);
}
.ind-spark {
  display: flex;
  align-items: flex-end;
  justify-content: flex-end;
  gap: 2px;
  width: 36px;
  height: 14px;
}
.ind-spark i {
  flex: 0 0 4px;
  width: 4px;
  min-height: 2px;
  border-radius: 1px;
  background: var(--apricot-deep);
}
.ind-spark i.current {
  background: var(--rust);
}
.ind-count {
  font-variant-numeric: tabular-nums;
  font-weight: 600;
  color: var(--text-primary);
}
.industry-row.active .ind-count {
  color: inherit;
}
.ind-delta {
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  text-align: center;
  padding: 1px 0;
  border-radius: var(--radius-full);
  color: var(--text-muted);
}
.ind-delta.is-pos {
  background: var(--apricot-wash);
  color: var(--rust);
  font-weight: 600;
}
.ind-delta.is-neg {
  background: var(--fog);
  color: var(--text-secondary);
}
.industry-row.active .ind-delta.is-pos {
  background: var(--card-bg);
}
.industry-row.active .ind-delta.is-neg {
  background: var(--card-bg);
}

.stock-panel {
  display: flex;
  flex-direction: column;
  min-height: 0;
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  background: var(--card-bg);
  box-shadow: var(--shadow-control);
  overflow: hidden;
}

.table-toolbar {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 8px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--border-light);
  flex-shrink: 0;
}
.toolbar-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.tech-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.mode-tabs {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  background: var(--fog);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-full);
}
.ma-toggle {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 30px;
  padding: 0 12px;
  border: 1px solid var(--border-light);
  border-radius: var(--radius-full);
  background: var(--card-bg);
  color: var(--text-secondary);
  font-family: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: background var(--transition-fast), color var(--transition-fast), border-color var(--transition-fast);
}
.ma-toggle:hover:not(:disabled) {
  border-color: var(--rust);
  color: var(--rust);
}
.ma-toggle.active {
  border-color: transparent;
  background: var(--apricot-wash);
  color: var(--rust);
}
.ma-toggle.active .tab-count {
  color: var(--rust);
}
.ma-toggle:disabled {
  opacity: 0.45;
  cursor: default;
}
.kdj-toggle:hover:not(:disabled) {
  border-color: var(--accent-violet);
  color: var(--accent-violet);
}
.kdj-toggle.active {
  background: var(--accent-violet-wash);
  color: var(--accent-violet);
}
.kdj-toggle.active .tab-count {
  color: var(--accent-violet);
}
.mode-tab {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 12px;
  border: none;
  border-radius: var(--radius-full);
  background: transparent;
  color: var(--text-secondary);
  font-family: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: background var(--transition-fast), color var(--transition-fast);
}
.mode-tab:hover {
  color: var(--ink);
}
.mode-tab.active {
  background: var(--card-bg);
  color: var(--rust);
  box-shadow: var(--shadow-control);
}
.tab-count {
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--text-muted);
}
.mode-tab.active .tab-count {
  color: var(--rust);
}

.page-count {
  font-size: 11px;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}

.table-scroll {
  flex: 1;
  min-height: 0;
  overflow: auto;
}

.pool-table {
  width: 100%;
  border-collapse: separate;
  border-spacing: 0;
  font-size: 12px;
}
.pool-table th {
  position: sticky;
  top: 0;
  z-index: 1;
  padding: 9px 12px;
  background: var(--fog);
  border-bottom: 1px solid var(--border);
  color: var(--text-muted);
  font-size: 11px;
  font-weight: 500;
  letter-spacing: 0.02em;
  text-align: left;
  white-space: nowrap;
}
.pool-table th.num,
.pool-table td.num {
  text-align: right;
  font-variant-numeric: tabular-nums;
}
.pool-table td.quota {
  font-weight: 600;
}
.pool-table td.up {
  color: var(--red);
}
.pool-table td.down {
  color: var(--green);
}
.pool-table td.flat {
  color: var(--text-muted);
}
.pool-table td {
  padding: 9px 12px;
  color: var(--text-secondary);
  border-bottom: 1px solid var(--border-light);
  white-space: nowrap;
  transition: background var(--transition-fast);
}
.pool-table tbody tr:last-child td {
  border-bottom: none;
}
.stock-row {
  cursor: pointer;
}
.stock-row:nth-child(even) td {
  background: var(--fog);
}
.stock-row:hover td {
  background: var(--rust-wash-strong);
}
.stock-row:active td {
  background: var(--apricot-wash);
}
.stock-row:focus-visible {
  outline-offset: -2px;
}
.cell-code {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-muted);
}
.cell-name {
  color: var(--text-primary);
  font-weight: 600;
}
.cell-industry {
  max-width: 150px;
}
.industry-tag {
  display: inline-block;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  vertical-align: middle;
  padding: 1px 8px;
  border: 1px solid var(--border-light);
  border-radius: var(--radius-full);
  background: var(--card-bg);
  color: var(--text-secondary);
  font-size: 11px;
  line-height: 1.6;
}
.cell-ma {
  min-width: 96px;
}
.tech-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.ma-tag {
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  border-radius: var(--radius-full);
  font-size: 11px;
  font-weight: 600;
  line-height: 1.6;
}
.ma-pullback {
  background: var(--apricot-wash);
  color: var(--rust);
}
.ma-near {
  background: var(--fog);
  color: var(--text-secondary);
  border: 1px solid var(--border-light);
}
.kdj-tag {
  background: var(--accent-violet-wash);
  color: var(--accent-violet);
}
.macd-tag {
  background: var(--sky-wash);
  color: var(--text-primary);
}
.ma-cross-tag {
  background: var(--fog);
  color: var(--text-secondary);
  border: 1px solid var(--border-light);
}
.shrink-tag {
  background: var(--sky-wash);
  color: var(--text-primary);
}
.breakout-tag {
  background: var(--apricot-wash);
  color: var(--rust);
}
.rsi-tag {
  background: var(--fog);
  color: var(--text-secondary);
  border: 1px solid var(--border-light);
}
.ma-none {
  color: var(--dove);
}
.cell-days {
  font-variant-numeric: tabular-nums;
}
.days-num {
  color: var(--text-primary);
  font-weight: 600;
}
.days-unit {
  margin-left: 3px;
  font-size: 11px;
  color: var(--text-muted);
}
.status-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 8px;
  border-radius: var(--radius-full);
  font-size: 11px;
  font-weight: 600;
  line-height: 1.6;
}
.status-tag::before {
  content: "";
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: currentColor;
}
.tag-new {
  background: var(--apricot-wash);
  color: var(--rust);
}
.tag-hold {
  background: var(--fog);
  color: var(--text-secondary);
}
.tag-exit {
  background: var(--sky-wash);
  color: var(--text-secondary);
}

.pager {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 10px 14px;
  background: var(--fog);
  border-top: 1px solid var(--border-light);
  flex-shrink: 0;
}
.pager button {
  height: 28px;
  padding: 0 14px;
  border: 1px solid var(--border-light);
  border-radius: var(--radius-full);
  background: var(--card-bg);
  color: var(--text-secondary);
  font-family: inherit;
  font-size: 12px;
  cursor: pointer;
  transition: background var(--transition-fast), color var(--transition-fast), border-color var(--transition-fast);
}
.pager button:hover:not(:disabled) {
  border-color: transparent;
  background: var(--apricot-wash);
  color: var(--rust);
}
.pager button:disabled {
  opacity: 0.45;
  cursor: default;
}
.pager-info {
  min-width: 62px;
  padding: 4px 12px;
  text-align: center;
  font-size: 12px;
  font-weight: 500;
  color: var(--text-secondary);
  background: var(--card-bg);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-full);
  font-variant-numeric: tabular-nums;
}

@media (max-width: 900px) {
  .summary-row {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .summary-note {
    grid-column: 1 / -1;
  }
  .content-grid {
    grid-template-columns: 1fr;
  }
  .industry-panel {
    max-height: 160px;
  }
}
</style>
