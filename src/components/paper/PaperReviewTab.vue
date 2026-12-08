<script setup>
/**
 * PaperReviewTab.vue — 复盘（FIFO 配对，只统计带 matches 的卖出）
 *
 * 样本 <10 必须标「不足」；老成交没有 matches 时单列，不伪造持有天数。
 */
import { computed } from "vue";
import { usePaperAccount } from "../../composables/usePaperAccount.js";

const pa = usePaperAccount();
const { review, overnight } = pa;

const enough = computed(() => review.value?.enough === true);
const rowsHold = computed(() => (review.value?.byHold || []).filter((b) => b.count > 0));
const rowsPattern = computed(() => (review.value?.byPattern || []).filter((b) => b.count > 0).slice(0, 8));

function fmt(v, d = 2) {
  return Number.isFinite(Number(v)) ? Number(v).toFixed(d) : "--";
}
function pct(v) {
  return v == null ? "--" : `${Number(v).toFixed(1)}%`;
}
</script>

<template>
  <div>
    <div class="metric-grid">
      <div class="metric"><span class="m-label">平仓配对</span><span class="m-value">{{ review.count }}</span></div>
      <div class="metric"><span class="m-label">胜率</span><span class="m-value">{{ pct(review.winRate) }}</span></div>
      <div class="metric"><span class="m-label">总盈亏</span><span class="m-value">{{ fmt(review.totalPnl) }}</span></div>
      <div class="metric"><span class="m-label">平均盈亏</span><span class="m-value">{{ fmt(review.avgPnl) }}</span></div>
    </div>
    <div v-if="!enough" class="insufficient">样本不足 10 笔，统计仅供参考</div>

    <div class="panel">
      <div class="panel-title">按持有期</div>
      <table v-if="rowsHold.length" class="paper-table">
        <thead><tr><th>持有期</th><th class="num">笔数</th><th class="num">胜率</th><th class="num">平均盈亏</th></tr></thead>
        <tbody>
          <tr v-for="b in rowsHold" :key="b.id">
            <td>{{ b.label }}</td><td class="num">{{ b.count }}</td>
            <td class="num">{{ pct(b.winRate) }}</td><td class="num">{{ fmt(b.avgPnl) }}</td>
          </tr>
        </tbody>
      </table>
      <div v-else class="state-text">暂无可统计的平仓配对</div>
    </div>

    <div class="panel">
      <div class="panel-title">按买入时战法</div>
      <table v-if="rowsPattern.length" class="paper-table">
        <thead><tr><th>战法</th><th class="num">笔数</th><th class="num">胜率</th><th class="num">平均盈亏</th></tr></thead>
        <tbody>
          <tr v-for="b in rowsPattern" :key="b.name">
            <td>{{ b.name }}</td><td class="num">{{ b.count }}</td>
            <td class="num">{{ pct(b.winRate) }}</td><td class="num">{{ fmt(b.avgPnl) }}</td>
          </tr>
        </tbody>
      </table>
      <div v-else class="state-text">暂无战法归因</div>
    </div>

    <div class="panel">
      <div class="panel-title">隔夜缺口</div>
      <div v-if="overnight.loading" class="state-text">计算中…</div>
      <div v-else-if="overnight.data" class="overnight">
        <span>样本 {{ overnight.data.count }} · 均值 {{ pct(overnight.data.meanGap) }} · 中位 {{ pct(overnight.data.medianGap) }}</span>
        <span v-if="!overnight.data.enough" class="insufficient">样本不足 10 笔</span>
      </div>
      <div v-else class="state-text">未计算（需逐只拉日 K）</div>
      <button class="ghost-btn" :disabled="overnight.loading" @click="pa.loadOvernightReview(true)">计算隔夜缺口</button>
    </div>
  </div>
</template>

<style scoped>
.metric-grid {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 10px;
}
.metric {
  background: var(--card-bg);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.m-label {
  font-size: 11px;
  color: var(--text-muted);
}
.m-value {
  font-size: 16px;
  font-weight: 600;
  color: var(--text-primary);
}
.insufficient {
  margin-top: 8px;
  font-size: 11px;
  color: var(--warn-ink);
}
.panel {
  margin-top: 14px;
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  padding: 12px;
}
.panel-title {
  font-size: 12px;
  color: var(--text-muted);
  margin-bottom: 8px;
}
.paper-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}
.paper-table th,
.paper-table td {
  padding: 5px 8px;
  border-bottom: 1px solid var(--border-light);
  text-align: left;
}
.paper-table th {
  color: var(--text-muted);
  font-weight: 500;
}
.num {
  text-align: right;
}
.overnight {
  display: flex;
  gap: 12px;
  font-size: 12px;
  color: var(--text-secondary);
  margin-bottom: 8px;
}
.ghost-btn {
  margin-top: 8px;
  border: 1px solid var(--border);
  background: none;
  border-radius: var(--radius-sm);
  padding: 5px 10px;
  cursor: pointer;
  font-size: 12px;
  color: var(--text-secondary);
}
.state-text {
  font-size: 12px;
  color: var(--text-muted);
}
</style>