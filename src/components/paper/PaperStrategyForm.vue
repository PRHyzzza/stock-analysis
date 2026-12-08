<script setup>
/**
 * PaperStrategyForm.vue — 组策略与仓位表单
 *
 * 只负责展示与提交 patch；归一化与持久化在 paperGroups / usePaperAccount。
 */
const props = defineProps({
  strategy: { type: Object, required: true },
});
const emit = defineEmits(["update", "update-auto"]);

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function patchRisk(key, value) {
  emit("update", { risk: { ...props.strategy.risk, [key]: value } });
}
function patchSizing(key, value) {
  emit("update", { sizing: { ...props.strategy.sizing, [key]: value } });
}
function patchScore(key, value) {
  emit("update", { scoreConfig: { ...props.strategy.scoreConfig, [key]: value } });
}
function patchHot(key, value) {
  emit("update", { hotConfig: { ...props.strategy.hotConfig, [key]: value } });
}
</script>

<template>
  <div class="strategy-form">
    <div class="form-row">
      <label>打分口径</label>
      <select :value="strategy.type" @change="emit('update', { type: $event.target.value })">
        <option value="score">6 因子参考分</option>
        <option value="hotSelect">热榜选股分</option>
      </select>
    </div>

    <template v-if="strategy.type === 'score'">
      <div class="form-row">
        <label>入选最低分</label>
        <input type="number" min="0" max="100" :value="strategy.scoreConfig.minScore" @change="patchScore('minScore', Number($event.target.value))" />
      </div>
      <div class="form-row">
        <label>每轮最多买入</label>
        <input type="number" min="1" max="5" :value="strategy.scoreConfig.maxPicks" @change="patchScore('maxPicks', Number($event.target.value))" />
      </div>
    </template>
    <template v-else>
      <div class="form-row">
        <label>入选最低分</label>
        <input type="number" min="0" max="200" :value="strategy.hotConfig.minScore" @change="patchHot('minScore', Number($event.target.value))" />
      </div>
      <div class="form-row">
        <label>每轮最多买入</label>
        <input type="number" min="1" max="20" :value="strategy.hotConfig.maxCandidates" @change="patchHot('maxCandidates', Number($event.target.value))" />
      </div>
    </template>

    <div class="form-row">
      <label>最大持仓只数</label>
      <input type="number" min="1" max="20" :value="strategy.risk.maxPositions" @change="patchRisk('maxPositions', Number($event.target.value))" />
    </div>
    <div class="form-row">
      <label>每日买入上限</label>
      <input type="number" min="1" max="100" :value="strategy.risk.maxBuysPerDay" @change="patchRisk('maxBuysPerDay', Number($event.target.value))" />
    </div>
    <div class="form-row">
      <label>同一代码每日一次</label>
      <input type="checkbox" :checked="strategy.risk.oncePerCodePerDay" @change="patchRisk('oncePerCodePerDay', $event.target.checked)" />
    </div>
    <div class="form-row">
      <label>允许加仓</label>
      <input type="checkbox" :checked="strategy.risk.allowAddToExisting" @change="patchRisk('allowAddToExisting', $event.target.checked)" />
    </div>
    <div class="form-row">
      <label>单笔最低金额（元）</label>
      <input type="number" min="0" :value="strategy.risk.minOrderAmount" @change="patchRisk('minOrderAmount', Number($event.target.value))" />
    </div>

    <div class="form-row">
      <label>仓位模式</label>
      <select :value="strategy.sizing.mode" @change="patchSizing('mode', $event.target.value)">
        <option value="equalWeight">等权目标</option>
        <option value="cashPct">现金百分比</option>
      </select>
    </div>
    <div v-if="strategy.sizing.mode === 'equalWeight'" class="form-row">
      <label>单只目标（权益 %）</label>
      <input type="number" min="1" max="100" :value="strategy.sizing.targetPct" @change="patchSizing('targetPct', Number($event.target.value))" />
    </div>
    <div v-else class="form-row">
      <label>每笔用现金（%）</label>
      <input type="number" min="1" max="100" :value="strategy.sizing.cashPct" @change="patchSizing('cashPct', Number($event.target.value))" />
    </div>
    <div class="form-row">
      <label>单只上限（权益 %）</label>
      <input type="number" min="1" max="100" :value="strategy.sizing.maxPositionPct" @change="patchSizing('maxPositionPct', Number($event.target.value))" />
    </div>
    <div class="form-row">
      <label>现金保留（%）</label>
      <input type="number" min="0" max="90" :value="strategy.risk.minCashReservePct" @change="patchRisk('minCashReservePct', Number($event.target.value))" />
    </div>
  </div>
</template>

<style scoped>
.strategy-form {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px 18px;
}
.form-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: 12px;
  color: var(--text-secondary);
}
.form-row input[type="number"],
.form-row select {
  width: 110px;
  padding: 4px 6px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--card-bg);
  color: var(--text-primary);
  font-size: 12px;
}
</style>