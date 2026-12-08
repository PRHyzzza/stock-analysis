<script setup>
/**
 * PaperPositionsTab.vue — 当前活动组的持仓表
 */
import { usePaperAccount } from "../../composables/usePaperAccount.js";

const emit = defineEmits(["open-detail"]);
const pa = usePaperAccount();
const { positionRows, missingPrices } = pa;

function fmt(v, d = 2) {
  return Number.isFinite(Number(v)) ? Number(v).toFixed(d) : "--";
}
function cls(v) {
  return Number(v) > 0 ? "up" : Number(v) < 0 ? "down" : "flat";
}
</script>

<template>
  <div>
    <div v-if="!positionRows.length" class="state-block">
      <div class="state-text">暂无持仓</div>
      <div class="state-sub">在「总览」买入后在此显示</div>
    </div>
    <table v-else class="paper-table">
      <thead>
        <tr>
          <th>代码</th><th>名称</th>
          <th class="num">持股</th><th class="num">成本</th><th class="num">现价</th>
          <th class="num">市值</th><th class="num">浮盈</th><th class="num">今日</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="p in positionRows" :key="p.code">
          <td><a class="code-link" @click="emit('open-detail', p.code)">{{ p.code }}</a></td>
          <td>{{ p.name || "--" }}</td>
          <td class="num">{{ p.shares }}</td>
          <td class="num">{{ fmt(p.costPrice) }}</td>
          <td class="num">{{ fmt(p.price) }}</td>
          <td class="num">{{ fmt(p.marketValue) }}</td>
          <td class="num" :class="cls(p.pnl)">{{ fmt(p.pnl) }}</td>
          <td class="num" :class="cls(p.dayPnl)">{{ p.dayPnl == null ? "--" : fmt(p.dayPnl) }}</td>
        </tr>
      </tbody>
    </table>
    <div v-if="missingPrices.length" class="miss-note">{{ missingPrices.length }} 只持仓缺实时报价，市值按成本价估值</div>
  </div>
</template>

<style scoped>
.paper-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}
.paper-table th,
.paper-table td {
  padding: 6px 8px;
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
.code-link {
  color: var(--rust);
  cursor: pointer;
}
.miss-note {
  margin-top: 8px;
  font-size: 11px;
  color: var(--warn-ink);
}
</style>