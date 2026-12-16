<script setup>
/**
 * MarketSentimentModal.vue — 当日市场情绪
 *
 * 数据：useMarketSentiment（同花顺涨停统计 + 涨停池题材 + 跌停池）
 * 口径：utils/marketSentiment.js::sentimentOf（0-100 分 / 标签 / 缺失标注）
 *
 * 只做环境描述：封板率、涨跌停、炸板、连板高度、连板梯队与题材热度。
 * 缺失字段显式标注并按中性计分，不产生买卖建议。
 */
import { computed, watch } from "vue";
import { useMarketSentiment } from "../composables/useMarketSentiment.js";

const props = defineProps({
  show: { type: Boolean, default: false },
});
const emit = defineEmits(["close"]);

const {
  sentiment,
  sentimentInfo: info,
  sentimentError,
  sentimentLoading,
  loadSentiment,
  ladder,
  ladderInfo,
  ladderError,
  ladderLoading,
  loadLadder,
} = useMarketSentiment();

const BOARD_LABELS = {
  one: "首板",
  two: "2 板",
  three: "3 板",
  four: "4 板",
  five_plus: "5 板+",
  six: "6 板",
  seven_over: "7 板+",
};

const PART_ROWS = [
  { key: "seal", label: "封板率", max: 35 },
  { key: "limitUp", label: "涨停家数", max: 25 },
  { key: "limitDown", label: "跌停家数", max: 15 },
  { key: "breakRate", label: "炸板率", max: 15 },
  { key: "board", label: "连板高度", max: 10 },
];

const MISSING_LABELS = {
  seal_rate: "封板率",
  limit_down: "跌停家数",
  all: "全部",
};

const hasData = computed(() => !!sentiment.value);

/** 情绪温度沿用涨跌色：偏热红、偏冷绿、中间用正文色 */
const toneClass = computed(() => {
  if (!info.value.available) return "";
  if (info.value.score >= 60) return "up";
  if (info.value.score < 40) return "down";
  return "";
});

const parts = computed(() =>
  PART_ROWS.map((p) => {
    const value = Number(info.value.parts?.[p.key]);
    const got = Number.isFinite(value) ? value : null;
    return { ...p, got, pct: got == null ? 0 : Math.min(100, (got / p.max) * 100) };
  })
);

const metrics = computed(() => {
  const s = sentiment.value || {};
  return [
    { label: "涨停", value: s.limit_up ?? "—" },
    { label: "跌停", value: s.limit_down ?? "—" },
    { label: "炸板", value: s.open_count ?? "—" },
    {
      label: "封板率",
      value: info.value.sealRatePct != null ? `${info.value.sealRatePct.toFixed(0)}%` : "—",
    },
    {
      label: "炸板率",
      value: info.value.breakRatePct != null ? `${info.value.breakRatePct.toFixed(0)}%` : "—",
    },
    { label: "最高连板", value: s.max_board ? `${s.max_board} 板` : "—" },
  ];
});

const boards = computed(() =>
  (sentiment.value?.boards || []).map((b) => ({
    label: BOARD_LABELS[b.level] || b.level,
    count: b.count,
    promotion: b.promotion_rate == null ? "—" : `${Math.round(b.promotion_rate * 100)}%`,
  }))
);

const themes = computed(() => sentiment.value?.themes || []);

// ── 连板天梯（近 30 交易日）──────────────────────────────────
const hasLadder = computed(() => !!ladder.value?.days?.length);

const ladderRows = computed(() =>
  (ladderInfo.value.levels || [])
    .filter((l) => l.samples > 0 || l.todayCount > 0)
    .map((l) => ({
      ...l,
      rateText: l.ratePct == null ? "—" : `${Math.round(l.ratePct)}%`,
    }))
);

const ladderRange = computed(() => {
  const { oldestDate, newestDate } = ladderInfo.value;
  if (!oldestDate || !newestDate) return "";
  return oldestDate === newestDate ? newestDate : `${oldestDate.slice(5)}~${newestDate.slice(5)}`;
});

const missingText = computed(() =>
  (info.value.missing || []).map((m) => MISSING_LABELS[m] || m).join("、")
);

function clock(ms) {
  if (!ms) return "";
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function refresh() {
  loadSentiment(true);
  loadLadder(true);
}

watch(
  () => props.show,
  (show) => {
    if (!show) return;
    loadSentiment();
    loadLadder();
  }
);
</script>

<template>
  <Teleport to="body">
    <div v-if="show" class="modal-overlay" @click.self="emit('close')">
      <div class="modal-container sentiment-container">
        <div class="modal-header">
          <div class="modal-header-left">
            <span class="modal-title">市场情绪</span>
            <span v-if="hasData" class="sentiment-badge" :class="toneClass">{{ info.label }}</span>
          </div>
          <div class="modal-header-actions">
            <span v-if="hasData" class="update-time">
              {{ sentiment.trade_date }} · {{ clock(sentiment.fetched_at) }}
            </span>
            <button class="refresh-btn" :disabled="sentimentLoading" @click="refresh">刷新</button>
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

        <div class="modal-body sentiment-body">
          <div v-if="sentimentError" class="error-banner">
            <span class="error-icon">!</span>
            <span class="error-text">{{ sentimentError }}</span>
          </div>

          <div v-if="sentimentLoading && !hasData" class="state-block">
            <span class="state-text">加载情绪数据…</span>
          </div>

          <template v-else-if="hasData">
            <div class="score-card">
              <div class="score-head">
                <span class="score-value" :class="toneClass">{{ info.score }}</span>
                <span class="score-max">/ 100</span>
                <span class="score-label" :class="toneClass">{{ info.label }}</span>
              </div>
              <p class="score-hint">{{ info.hint }}</p>
              <div class="score-parts">
                <div v-for="p in parts" :key="p.key" class="part">
                  <div class="part-head">
                    <span class="part-label">{{ p.label }}</span>
                    <span class="part-value">
                      {{ p.got == null ? "—" : p.got.toFixed(1) }}<i>/{{ p.max }}</i>
                    </span>
                  </div>
                  <div class="part-track">
                    <div class="part-bar" :style="{ width: p.pct + '%' }" />
                  </div>
                </div>
              </div>
            </div>

            <div class="metric-grid">
              <div v-for="m in metrics" :key="m.label" class="metric">
                <span class="metric-value">{{ m.value }}</span>
                <span class="metric-label">{{ m.label }}</span>
              </div>
            </div>

            <section v-if="boards.length || hasLadder || ladderLoading || ladderError" class="sentiment-section">
              <div class="section-head">
                <span class="section-title">连板梯队</span>
                <span v-if="boards.length" class="section-note">当日分布 · 晋级率 = 本档由低一档晋级</span>
              </div>
              <div v-if="boards.length" class="board-list">
                <div v-for="b in boards" :key="b.label" class="board-row">
                  <span class="board-level">{{ b.label }}</span>
                  <span class="board-count">{{ b.count }} 家</span>
                  <span class="board-promo">{{ b.promotion }}</span>
                </div>
              </div>

              <div class="ladder-block">
                <div class="section-head ladder-head">
                  <span class="ladder-title">近 30 交易日晋级率</span>
                  <span v-if="hasLadder" class="section-note">
                    {{ ladderRange }} · 仅计已有次日结果 · 样本 &lt;10 仅供参考
                  </span>
                </div>
                <div v-if="hasLadder" class="ladder-list">
                  <div class="ladder-row ladder-row--head">
                    <span>档位</span>
                    <span>样本</span>
                    <span>晋级</span>
                    <span class="ladder-rate">晋级率</span>
                  </div>
                  <div v-for="r in ladderRows" :key="r.id" class="ladder-row">
                    <span class="board-level">{{ r.label }}</span>
                    <span class="ladder-num">{{ r.samples }}</span>
                    <span class="ladder-num">{{ r.promoted }}</span>
                    <span
                      class="ladder-rate"
                      :class="{ 'is-unreliable': !r.reliable }"
                      :title="!r.reliable ? '样本不足 10，仅供参考' : ''"
                    >{{ r.rateText }}</span>
                  </div>
                </div>
                <div v-else-if="ladderLoading" class="section-empty">加载连板天梯…</div>
                <div v-else-if="ladderError" class="section-empty">{{ ladderError }}</div>
              </div>
            </section>

            <section class="sentiment-section">
              <div class="section-head">
                <span class="section-title">涨停题材</span>
                <span v-if="themes.length" class="section-note">按涨停池归因计数</span>
              </div>
              <div v-if="themes.length" class="theme-list">
                <span v-for="t in themes" :key="t.name" class="theme-chip">
                  {{ t.name }}<b>{{ t.count }}</b>
                </span>
              </div>
              <div v-else class="section-empty">题材归因暂未就绪</div>
            </section>

            <p v-if="missingText" class="missing-note">
              缺失：{{ missingText }}，该项按中性分计入
            </p>
            <p class="disclaimer">
              数据：同花顺涨停统计 / 涨停池 / 跌停池。情绪只作环境参考，不构成买卖建议。
            </p>
          </template>

          <div v-else-if="!sentimentError" class="state-block">
            <span class="state-text">{{ info.hint }}</span>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
@import "../assets/modal.css";

.sentiment-container {
  width: 660px;
  max-height: 85vh;
}

.sentiment-badge {
  font-size: 11px;
  font-weight: 600;
  padding: 2px 9px;
  border-radius: var(--radius-full);
  background: var(--fog);
  color: var(--text-secondary);
}

.sentiment-badge.up {
  background: var(--red-bg);
}

.sentiment-badge.down {
  background: var(--green-bg);
}

.update-time {
  font-size: 11px;
  color: var(--text-muted);
  margin-right: 4px;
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

.sentiment-body {
  display: block;
  padding: 18px 22px 22px;
  overflow-y: auto;
}

.score-card {
  padding: 16px 18px;
  border: 1px solid var(--border-light);
  border-radius: var(--radius-lg);
  background: var(--fog);
}

.score-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
}

.score-value {
  font-size: 34px;
  font-weight: 700;
  line-height: 1;
  letter-spacing: -0.02em;
  color: var(--text-primary);
}

.score-max {
  font-size: 12px;
  color: var(--text-muted);
}

.score-label {
  font-size: 15px;
  font-weight: 600;
  color: var(--text-primary);
}

.score-hint {
  margin: 8px 0 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-secondary);
}

.score-parts {
  display: grid;
  grid-template-columns: repeat(5, 1fr);
  gap: 10px;
  margin-top: 14px;
}

.part-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 4px;
  font-size: 11px;
  color: var(--text-muted);
  margin-bottom: 4px;
}

.part-value {
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
}
.part-value i {
  font-style: normal;
  color: var(--text-muted);
}

.part-track {
  height: 3px;
  border-radius: var(--radius-full);
  background: var(--border-light);
  overflow: hidden;
}

.part-bar {
  height: 100%;
  background: var(--rust);
  border-radius: var(--radius-full);
}

.metric-grid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 1px;
  margin-top: 14px;
  border: 1px solid var(--border-light);
  border-radius: var(--radius-lg);
  overflow: hidden;
  background: var(--border-light);
}

.metric {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 12px 14px;
  background: var(--card-bg);
}

.metric-value {
  font-size: 18px;
  font-weight: 600;
  color: var(--text-primary);
  font-variant-numeric: tabular-nums;
}

.metric-label {
  font-size: 11px;
  color: var(--text-muted);
}

.sentiment-section {
  margin-top: 18px;
}

.section-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 8px;
}

.section-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
}

.section-note {
  font-size: 11px;
  color: var(--text-muted);
}

.section-empty {
  font-size: 12px;
  color: var(--text-muted);
  padding: 10px 0;
}

.board-list {
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  overflow: hidden;
}

.board-row {
  display: grid;
  grid-template-columns: 72px 1fr 64px;
  align-items: center;
  padding: 8px 14px;
  font-size: 12px;
  border-top: 1px solid var(--border-light);
}
.board-row:first-child {
  border-top: none;
}

.board-level {
  color: var(--text-secondary);
}

.board-count {
  color: var(--text-primary);
  font-variant-numeric: tabular-nums;
}

.board-promo {
  text-align: right;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}

.ladder-block {
  margin-top: 14px;
}

.ladder-head {
  margin-bottom: 6px;
}

.ladder-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
}

.ladder-list {
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  overflow: hidden;
}

.ladder-row {
  display: grid;
  grid-template-columns: 72px 1fr 1fr 64px;
  align-items: center;
  padding: 7px 14px;
  font-size: 12px;
  border-top: 1px solid var(--border-light);
}
.ladder-row:first-child {
  border-top: none;
}

.ladder-row--head {
  font-size: 11px;
  color: var(--text-muted);
  background: var(--fog);
}

.ladder-num {
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
}

.ladder-rate {
  text-align: right;
  color: var(--text-primary);
  font-variant-numeric: tabular-nums;
}

.ladder-rate.is-unreliable {
  color: var(--text-muted);
}

.theme-list {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.theme-chip {
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
  padding: 4px 10px;
  font-size: 12px;
  color: var(--text-secondary);
  background: var(--fog);
  border-radius: var(--radius-full);
}

.theme-chip b {
  font-weight: 600;
  color: var(--rust);
  font-variant-numeric: tabular-nums;
}

.missing-note {
  margin: 14px 0 0;
  font-size: 11px;
  line-height: 1.6;
  color: var(--danger-ink);
}

.disclaimer {
  margin: 10px 0 0;
  font-size: 11px;
  line-height: 1.6;
  color: var(--text-muted);
}
</style>