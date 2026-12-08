<script setup>
/**
 * PaperPoolTab.vue — 当前活动组的自选池
 *
 * 池只作为自动买入的候选来源；两套评分（参考分/选股分）只做展示，不参与成交。
 */
import { ref, computed } from "vue";
import { usePaperAccount } from "../../composables/usePaperAccount.js";

const emit = defineEmits(["open-detail"]);
const pa = usePaperAccount();
const { pool, poolScores, poolScoreBusy, poolScoreProgress, loadPoolScores } = pa;

const code = ref("");
const hint = ref("");

const rows = computed(() =>
  pool.value.map((p) => {
    const entry = poolScores.value?.[p.code] || null;
    return {
      ...p,
      score: entry?.res?.enough ? entry.res.score : null,
      hot: entry?.hot?.enough ? entry.hot.score : null,
      error: entry?.error || entry?.hotError || "",
    };
  })
);

function add() {
  const c = String(code.value ?? "").trim();
  if (!/^\d{6}$/.test(c)) {
    hint.value = "请输入 6 位 A 股代码";
    return;
  }
  const added = pa.addToPool([{ code: c, name: "", source: "manual" }]);
  hint.value = added.length ? "" : "已在池中";
  code.value = "";
}

function remove(row) {
  pa.removeFromPool(row.code);
}

function fmt(v, d = 1) {
  return Number.isFinite(Number(v)) ? Number(v).toFixed(d) : "--";
}
</script>

<template>
  <div>
    <div class="pool-add">
      <input v-model="code" class="code-input" placeholder="6 位 A 股代码" @keydown.enter="add" />
      <button class="ghost-btn" @click="add">加入</button>
      <button class="ghost-btn" :disabled="poolScoreBusy || !pool.length" @click="loadPoolScores(true)">
        {{ poolScoreBusy ? `打分中 ${poolScoreProgress.done}/${poolScoreProgress.total}` : "重算评分" }}
      </button>
      <span v-if="hint" class="hint">{{ hint }}</span>
    </div>

    <div v-if="!rows.length" class="state-block">
      <div class="state-text">自选池为空</div>
      <div class="state-sub">自动买入只从本池挑选候选</div>
    </div>
    <table v-else class="paper-table">
      <thead>
        <tr>
          <th>代码</th><th>名称</th>
          <th class="num">参考分</th><th class="num">选股分</th>
          <th>备注</th><th></th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="row in rows" :key="row.code">
          <td><a class="code-link" @click="emit('open-detail', row.code)">{{ row.code }}</a></td>
          <td>{{ row.name || "--" }}</td>
          <td class="num">{{ fmt(row.score) }}</td>
          <td class="num">{{ fmt(row.hot) }}</td>
          <td class="note">{{ row.error }}</td>
          <td><button class="mini-btn" @click="remove(row)">移出</button></td>
        </tr>
      </tbody>
    </table>
  </div>
</template>

<style scoped>
.pool-add {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
  margin-bottom: 12px;
}
.code-input {
  width: 140px;
  padding: 6px 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--card-bg);
  color: var(--text-primary);
  font-size: 13px;
}
.ghost-btn {
  border: 1px solid var(--border);
  background: none;
  border-radius: var(--radius-sm);
  padding: 5px 10px;
  cursor: pointer;
  font-size: 12px;
  color: var(--text-secondary);
}
.ghost-btn:disabled {
  opacity: 0.45;
  cursor: default;
}
.hint {
  font-size: 11px;
  color: var(--warn-ink);
}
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
.note {
  color: var(--text-muted);
  font-size: 11px;
}
.mini-btn {
  border: none;
  background: none;
  cursor: pointer;
  font-size: 11px;
  color: var(--text-muted);
}
.mini-btn:hover {
  color: var(--danger-ink);
}
</style>