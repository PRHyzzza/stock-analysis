<script setup>
/**
 * PaperOverviewTab.vue — 总览 + 手动下单票据
 *
 * 手动买卖只走 usePaperAccount（实时价 + previewOrder + applyOrder），
 * 自动买入不影响本表单；卖出始终手动。
 */
import { ref, computed } from "vue";
import { usePaperAccount } from "../../composables/usePaperAccount.js";

const emit = defineEmits(["open-detail"]);
const pa = usePaperAccount();
const { account, summary, positionRows, ticket, scoreInfo, busy, canTrade, tradeBlockedReason, tradeSession } = pa;

const code = ref("");
const shares = ref(100);
const hint = ref("");

const previewBuy = computed(() => (ticket.value?.price > 0 ? pa.preview("buy", Number(shares.value), tradeSession.value) : null));
const previewSell = computed(() => (ticket.value?.price > 0 ? pa.preview("sell", Number(shares.value), tradeSession.value) : null));

async function lookup() {
  const c = String(code.value ?? "").trim();
  if (!/^\d{6}$/.test(c)) {
    hint.value = "请输入 6 位 A 股代码";
    return;
  }
  await pa.loadTicket(c);
  await pa.loadScore(c);
  hint.value = ticket.value.error || "";
}

async function submit(side) {
  const c = String(code.value ?? "").trim();
  if (!/^\d{6}$/.test(c)) {
    hint.value = "请输入 6 位 A 股代码";
    return;
  }
  hint.value = "";
  const meta = {
    source: "manual",
    score: scoreInfo.value?.res?.enough ? scoreInfo.value.res.score : null,
    patterns: scoreInfo.value?.res?.patternHits || [],
  };
  const res = side === "buy" ? await pa.buy({ code: c, shares: Number(shares.value), meta }) : await pa.sell({ code: c, shares: Number(shares.value), meta });
  hint.value = res.ok ? "已成交" : res.reason || "下单失败";
}

function fmt(v, d = 2) {
  return Number.isFinite(Number(v)) ? Number(v).toFixed(d) : "--";
}

const recentTrades = computed(() => (account.value.trades || []).slice().reverse().slice(0, 6));
</script>

<template>
  <div class="overview">
    <div class="metric-grid">
      <div class="metric"><span class="m-label">总权益</span><span class="m-value">{{ fmt(summary.equity) }}</span></div>
      <div class="metric"><span class="m-label">现金</span><span class="m-value">{{ fmt(summary.cash) }}</span></div>
      <div class="metric"><span class="m-label">总收益</span><span class="m-value">{{ summary.totalReturn != null ? summary.totalReturn.toFixed(2) + "%" : "--" }}</span></div>
      <div class="metric"><span class="m-label">最大回撤</span><span class="m-value">{{ summary.navDays ? summary.maxDrawdown.toFixed(2) + "%" : "--" }}</span></div>
    </div>

    <div class="panel">
      <div class="panel-title">下单</div>
      <div class="trade-row">
        <input v-model="code" class="code-input" placeholder="6 位 A 股代码" @keydown.enter="lookup" @blur="lookup" />
        <button class="ghost-btn" :disabled="!canTrade" @click="lookup">取价</button>
        <input v-model.number="shares" class="qty-input" type="number" min="1" step="100" />
        <button class="trade-btn buy" :disabled="busy || !canTrade" @click="submit('buy')">买入</button>
        <button class="trade-btn sell" :disabled="busy || !canTrade" @click="submit('sell')">卖出</button>
      </div>
      <div class="trade-hint">
        <span v-if="!canTrade">{{ tradeBlockedReason }}</span>
        <span v-else-if="ticket.price">现价 {{ fmt(ticket.price) }} · {{ ticket.name }}</span>
        <span v-if="hint" class="hint">{{ hint }}</span>
      </div>
      <div v-if="previewBuy?.ok || previewSell?.ok" class="preview">
        <span v-if="previewBuy?.ok">买入 {{ previewBuy.shares }} 股 @ {{ fmt(previewBuy.price) }}，费用 {{ fmt(previewBuy.feeTotal) }}</span>
        <span v-if="previewSell?.ok">卖出 {{ previewSell.shares }} 股 @ {{ fmt(previewSell.price) }}，费用 {{ fmt(previewSell.feeTotal) }}</span>
      </div>
    </div>

    <div class="panel">
      <div class="panel-title">最近成交</div>
      <div v-if="!recentTrades.length" class="state-block">
        <div class="state-text">暂无成交</div>
        <div class="state-sub">买入或卖出后在此显示</div>
      </div>
      <table v-else class="paper-table">
        <thead>
          <tr><th>日期</th><th>代码</th><th>方向</th><th class="num">价</th><th class="num">股数</th><th class="num">金额</th><th>来源</th></tr>
        </thead>
        <tbody>
          <tr v-for="t in recentTrades" :key="t.id">
            <td>{{ t.date }}</td>
            <td><a class="code-link" @click="emit('open-detail', t.code)">{{ t.code }}</a></td>
            <td>{{ t.side === "buy" ? "买" : "卖" }}</td>
            <td class="num">{{ fmt(t.price) }}</td>
            <td class="num">{{ t.shares }}</td>
            <td class="num">{{ fmt(t.amount) }}</td>
            <td>{{ t.meta?.source === "auto" ? "自动" : "手动" }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style scoped>
.overview {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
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
  color: var(--text-primary);
  font-weight: 600;
}
.panel {
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  padding: 12px;
}
.panel-title {
  font-size: 12px;
  color: var(--text-muted);
  margin-bottom: 8px;
}
.trade-row {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
}
.code-input,
.qty-input {
  padding: 6px 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--card-bg);
  color: var(--text-primary);
  font-size: 13px;
}
.code-input {
  width: 140px;
}
.qty-input {
  width: 100px;
}
.ghost-btn {
  border: 1px solid var(--border);
  background: none;
  border-radius: var(--radius-sm);
  padding: 6px 10px;
  cursor: pointer;
  font-size: 12px;
  color: var(--text-secondary);
}
.trade-btn {
  border: none;
  border-radius: var(--radius-sm);
  padding: 6px 14px;
  cursor: pointer;
  font-size: 13px;
}
.trade-btn.buy {
  background: var(--red-bg);
  color: var(--red);
}
.trade-btn.sell {
  background: var(--green-bg);
  color: var(--green);
}
.trade-btn:disabled {
  opacity: 0.45;
  cursor: default;
}
.trade-hint {
  display: flex;
  gap: 14px;
  margin-top: 8px;
  font-size: 11px;
  color: var(--text-muted);
}
.hint {
  color: var(--warn-ink);
}
.preview {
  margin-top: 6px;
  font-size: 12px;
  color: var(--text-secondary);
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
.code-link {
  color: var(--rust);
  cursor: pointer;
}
</style>