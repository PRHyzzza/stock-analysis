<script setup>
/**
 * PaperTradesTab.vue — 当前活动组的成交流水（最新在前）
 */
import { computed } from "vue";
import { usePaperAccount } from "../../composables/usePaperAccount.js";

const emit = defineEmits(["open-detail"]);
const pa = usePaperAccount();
const { account } = pa;

const rows = computed(() => (account.value.trades || []).slice().reverse().slice(0, 200));

function fmt(v, d = 2) {
  return Number.isFinite(Number(v)) ? Number(v).toFixed(d) : "--";
}
function sideText(t) {
  return t.side === "buy" ? "买" : "卖";
}
function sessionText(t) {
  return t.session === "afterHours" ? "盘后固定价" : "连续竞价";
}
</script>

<template>
  <div>
    <div v-if="!rows.length" class="state-block">
      <div class="state-text">暂无成交</div>
      <div class="state-sub">买入或卖出后在此显示</div>
    </div>
    <template v-else>
      <table class="paper-table">
        <thead>
          <tr>
            <th>日期</th><th>时间</th><th>代码</th><th>名称</th><th>方向</th>
            <th class="num">价</th><th class="num">股数</th><th class="num">金额</th>
            <th class="num">费用</th><th class="num">平仓盈亏</th><th>时段</th><th>来源</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="t in rows" :key="t.id">
            <td>{{ t.date }}</td>
            <td>{{ t.time || "--" }}</td>
            <td><a class="code-link" @click="emit('open-detail', t.code)">{{ t.code }}</a></td>
            <td>{{ t.name || "--" }}</td>
            <td>{{ sideText(t) }}</td>
            <td class="num">{{ fmt(t.price) }}</td>
            <td class="num">{{ t.shares }}</td>
            <td class="num">{{ fmt(t.amount) }}</td>
            <td class="num">{{ fmt(t.feeTotal) }}</td>
            <td class="num" :class="Number(t.realized) > 0 ? 'up' : Number(t.realized) < 0 ? 'down' : 'flat'">
              {{ t.realized == null ? "--" : fmt(t.realized) }}
            </td>
            <td>{{ sessionText(t) }}</td>
            <td>{{ t.meta?.source === "auto" ? "自动" : "手动" }}</td>
          </tr>
        </tbody>
      </table>
      <div class="table-note">只显示最近 200 笔</div>
    </template>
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
  padding: 5px 7px;
  border-bottom: 1px solid var(--border-light);
  text-align: left;
  white-space: nowrap;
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
.table-note {
  margin-top: 6px;
  font-size: 11px;
  color: var(--text-muted);
}
</style>