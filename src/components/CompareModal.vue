<script setup>
/**
 * CompareModal.vue — 美元 / 恒生 走势对比弹窗
 *
 * 两条量级差很远的日线（恒指点位 ~23000、美元指数 ~120）不能同轴直接叠，
 * 统一「重基 100」：各自除以共同首日收盘再 ×100，从 100 起算，读涨跌幅与背离。
 * 另给一个按日收益率算的 60 日滚动相关系数，说明联动是走强还是反转。
 *
 * 数据：utils/compareSeries.js（纯函数：对齐 / 重基 / 相关）+ useUsdHsiCompare.js（取数）。
 */
import { ref, computed, watch, nextTick, onUnmounted } from "vue";
import { createChart, ColorType, LineSeries } from "lightweight-charts";
import { useUsdHsiCompare } from "../composables/useUsdHsiCompare.js";
import {
  alignByDate,
  rebaseTo100,
  pctReturns,
  rollingCorrelation,
  latestCorrelation,
} from "../utils/compareSeries.js";
import {
  CHART_BG, CHART_TEXT, CHART_GRID, CHART_BORDER,
  CHART_CROSSHAIR, CHART_CROSSHAIR_LABEL, CHART_BORDER_BASE,
  FLOW_MA, RUST,
} from "../utils/chartTheme.js";

const props = defineProps({
  show: { type: Boolean, default: false },
});
const emit = defineEmits(["close"]);

const { data, loading, error, stale, range, load, setRange } = useUsdHsiCompare();

const RANGES = [
  { key: "1y", label: "1Y" },
  { key: "2y", label: "2Y" },
  { key: "3y", label: "3Y" },
  { key: "5y", label: "5Y" },
  { key: "10y", label: "10Y" },
];

// 两条线用令牌色：rust（恒生）+ accent-violet（美元指数），浅色背景下区分清晰
const COLORS = { hsi: RUST, usd: FLOW_MA };

const chartContainer = ref(null);
let chart = null;
let hsiSeries = null;
let fxSeries = null;

const aligned = computed(() => {
  if (!data.value) return null;
  const a = alignByDate(data.value.hsi, data.value.usd);
  return a.dates.length ? a : null;
});

const hsiRebased = computed(() => (aligned.value ? rebaseTo100(aligned.value.left) : []));
const fxRebased = computed(() => (aligned.value ? rebaseTo100(aligned.value.right) : []));

/** 区间内两端的涨跌幅（重基后等价），给图例直接读数 */
const summary = computed(() => {
  const a = aligned.value;
  if (!a || a.dates.length < 2) return null;
  const firstHsi = a.left[0].close;
  const lastHsi = a.left[a.left.length - 1].close;
  const firstFx = a.right[0].close;
  const lastFx = a.right[a.right.length - 1].close;
  return {
    hsiPct: firstHsi > 0 ? (lastHsi / firstHsi - 1) * 100 : null,
    fxPct: firstFx > 0 ? (lastFx / firstFx - 1) * 100 : null,
  };
});

/** 60 日收益率滚动相关的最新值；样本不足返回 null（不拿半截窗口硬算） */
const corr = computed(() => {
  const a = aligned.value;
  if (!a || a.dates.length < 62) return null;
  const rx = pctReturns(a.left.map((p) => p.close));
  const ry = pctReturns(a.right.map((p) => p.close));
  return latestCorrelation(rollingCorrelation(rx, ry, 60));
});

function fmtPct(v) {
  if (v == null || !Number.isFinite(v)) return "--";
  return `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`;
}

function initChart() {
  if (!chartContainer.value || chart) return;
  chart = createChart(chartContainer.value, {
    width: chartContainer.value.clientWidth || 760,
    height: chartContainer.value.clientHeight || 360,
    layout: {
      background: { type: ColorType.Solid, color: CHART_BG },
      textColor: CHART_TEXT,
      fontSize: 11,
      attributionLogo: false,
    },
    grid: {
      vertLines: { color: CHART_GRID },
      horzLines: { color: CHART_GRID },
    },
    crosshair: {
      mode: 0,
      vertLine: { color: CHART_CROSSHAIR, width: 1, style: 2, labelBackgroundColor: CHART_CROSSHAIR_LABEL },
      horzLine: { color: CHART_CROSSHAIR, width: 1, style: 2, labelBackgroundColor: CHART_CROSSHAIR_LABEL },
    },
    rightPriceScale: {
      borderColor: CHART_BORDER,
      scaleMargins: { top: 0.12, bottom: 0.12 },
    },
    timeScale: {
      borderColor: CHART_BORDER,
      timeVisible: false,
      ticksVisible: true,
      fixLeftEdge: true,
      fixRightEdge: true,
    },
    handleScroll: { vertTouchDrag: false },
  });

  hsiSeries = chart.addSeries(LineSeries, {
    color: COLORS.hsi,
    lineWidth: 2,
    priceLineVisible: false,
    lastValueVisible: false,
    crosshairMarkerVisible: true,
  });
  fxSeries = chart.addSeries(LineSeries, {
    color: COLORS.usd,
    lineWidth: 2,
    priceLineVisible: false,
    lastValueVisible: false,
    crosshairMarkerVisible: true,
  });
  // 100 基准线（重基后的起跑线）
  hsiSeries.createPriceLine({
    price: 100,
    color: CHART_BORDER_BASE,
    lineWidth: 1,
    lineStyle: 2,
    axisLabelVisible: true,
    title: "",
  });

  const observer = new ResizeObserver(() => {
    if (chartContainer.value && chart) {
      chart.applyOptions({
        width: chartContainer.value.clientWidth,
        height: chartContainer.value.clientHeight,
      });
    }
  });
  observer.observe(chartContainer.value);
  chart._observer = observer;
}

function render() {
  if (!chart || !hsiSeries || !fxSeries) return;
  hsiSeries.setData(hsiRebased.value.map((p) => ({ time: p.date, value: p.value })));
  fxSeries.setData(fxRebased.value.map((p) => ({ time: p.date, value: p.value })));
  chart.timeScale().fitContent();
}

function disposeChart() {
  if (chart) {
    try {
      chart._observer?.disconnect();
      chart.remove();
    } catch {}
    chart = null;
    hsiSeries = null;
    fxSeries = null;
  }
}

// 数据变化（首次到达 / 切区间 / 刷新）→ 重画
watch([hsiRebased, fxRebased], () => render());

// 开关弹窗：打开拉数、建图；关闭销毁
watch(
  () => props.show,
  async (v) => {
    if (v) {
      load();
      await nextTick();
      initChart();
      render();
    } else {
      disposeChart();
    }
  }
);

onUnmounted(disposeChart);
</script>

<template>
  <Teleport to="body">
    <div v-if="show" class="modal-overlay" @click.self="emit('close')">
      <div class="modal-container compare-modal">
        <div class="modal-header">
          <div class="cmp-title-row">
            <span class="cmp-icon">
              <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                <path d="M2 15 7 9l3 2.5L14 5l4 3" />
                <path d="M2 18h16" />
              </svg>
            </span>
            <span class="modal-title">美元 / 恒生 走势对比</span>
          </div>
          <div class="cmp-actions">
            <div class="range-tabs" role="group" aria-label="时间区间">
              <button
                v-for="r in RANGES"
                :key="r.key"
                class="range-tab"
                :class="{ active: range === r.key }"
                :aria-pressed="range === r.key"
                @click="setRange(r.key)"
              >
                {{ r.label }}
              </button>
            </div>
            <button class="btn-close" aria-label="关闭" @click="emit('close')">
              <svg width="18" height="18" viewBox="0 0 18 18" fill="none">
                <path d="M4 4L14 14M14 4L4 14" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
              </svg>
            </button>
          </div>
        </div>

        <div class="modal-body cmp-body">
          <div class="legend">
            <span class="legend-item">
              <span class="dot" :style="{ background: COLORS.hsi }"></span>
              <span class="legend-name">恒生指数</span>
              <span class="legend-val">{{ summary ? fmtPct(summary.hsiPct) : "--" }}</span>
            </span>
            <span class="legend-item">
              <span class="dot" :style="{ background: COLORS.usd }"></span>
              <span class="legend-name">美元指数</span>
              <span class="legend-val">{{ summary ? fmtPct(summary.fxPct) : "--" }}</span>
            </span>
            <span
              v-if="corr != null"
              class="corr-chip"
              title="按日收益率计算的 60 日滚动 Pearson 相关系数（价格水平相关会被趋势放大，故用收益）"
            >
              60日相关系数 {{ corr.toFixed(2) }}
            </span>
          </div>

          <div class="chart-wrap">
            <div ref="chartContainer" class="chart"></div>
            <div v-if="loading && !data" class="chart-state">加载中…</div>
            <div v-else-if="error" class="chart-state is-error">
              <span>{{ error }}</span>
              <button class="retry-btn" @click="load">重试</button>
            </div>
            <div v-else-if="stale" class="chart-stale">
              <span>更新失败 · 显示上次数据</span>
              <button class="retry-link" @click="load">重试</button>
            </div>
          </div>

          <p class="cmp-note">
            重基 100（共同首日 = 100）；美元指数为美联储广义贸易加权美元指数（FRED，日线，约滞后 1–3 个交易日），与恒指按共同交易日对齐，不插值。
          </p>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style>
@import "../assets/modal.css";
</style>

<style scoped>
.compare-modal {
  width: 860px;
}

.cmp-title-row {
  display: flex;
  align-items: center;
  gap: 10px;
}

.cmp-icon {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border-radius: var(--radius-xs);
  background: var(--apricot-wash);
  color: var(--rust);
}

.cmp-actions {
  display: flex;
  align-items: center;
  gap: 12px;
}

.range-tabs {
  display: flex;
  align-items: center;
  gap: 1px;
  padding: 2px;
  background: var(--fog);
  border-radius: var(--radius-full);
}

.range-tab {
  height: 24px;
  padding: 0 12px;
  border: none;
  border-radius: var(--radius-full);
  background: transparent;
  color: var(--text-secondary);
  font-family: inherit;
  font-size: 12px;
  font-weight: 500;
  line-height: 1;
  cursor: pointer;
  transition: background var(--transition-fast), color var(--transition-fast);
}

.range-tab:hover {
  color: var(--ink);
}

.range-tab.active {
  background: var(--card-bg);
  color: var(--ink);
  box-shadow: var(--shadow-card);
}

.cmp-body {
  padding: 18px 20px 16px;
  overflow-y: auto;
}

.legend {
  display: flex;
  align-items: center;
  gap: 18px;
  margin-bottom: 12px;
}

.legend-item {
  display: inline-flex;
  align-items: baseline;
  gap: 7px;
  font-size: 12px;
}

.dot {
  width: 9px;
  height: 9px;
  border-radius: var(--radius-full);
  align-self: center;
  flex-shrink: 0;
}

.legend-name {
  color: var(--text-secondary);
  font-weight: 500;
}

.legend-val {
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--text-primary);
}

.corr-chip {
  margin-left: auto;
  font-size: 12px;
  color: var(--text-muted);
  background: var(--fog);
  padding: 3px 10px;
  border-radius: var(--radius-full);
  font-variant-numeric: tabular-nums;
}

.chart-wrap {
  position: relative;
  height: 380px;
  border-radius: var(--radius-sm);
  overflow: hidden;
}

.chart {
  width: 100%;
  height: 100%;
}

.chart-state {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  font-size: 13px;
  color: var(--text-muted);
  background: var(--card-bg);
}

.chart-state.is-error {
  flex-direction: column;
  color: var(--danger-ink);
}

.retry-btn {
  height: 26px;
  padding: 0 14px;
  border: 1px solid var(--border);
  border-radius: var(--radius-full);
  background: transparent;
  color: var(--text-secondary);
  font-family: inherit;
  font-size: 12px;
  cursor: pointer;
}

.retry-btn:hover {
  border-color: var(--ink);
  color: var(--ink);
}

.chart-stale {
  position: absolute;
  top: 8px;
  right: 8px;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 3px 10px;
  border-radius: var(--radius-full);
  background: var(--warn-bg);
  color: var(--warn-ink);
  font-size: 12px;
}

.retry-link {
  border: none;
  background: transparent;
  color: var(--warn-ink);
  font-family: inherit;
  font-size: 12px;
  text-decoration: underline;
  cursor: pointer;
  padding: 0;
}

.cmp-note {
  margin: 10px 0 0;
  font-size: 11px;
  line-height: 1.5;
  color: var(--text-muted);
}
</style>
