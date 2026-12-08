<script setup>
/**
 * PaperSettingsTab.vue — 组配置、策略、自动交易开关、账本
 */
import { computed, ref, onUnmounted } from "vue";
import { usePaperAccount } from "../../composables/usePaperAccount.js";
import PaperStrategyForm from "./PaperStrategyForm.vue";

const pa = usePaperAccount();
const { activeGroup, updateConfig, updateStrategy, updateAuto, exportLedger, importLedger, resetAccount, runAutoScan } = pa;
const scanHint = ref("");
async function scanNow() {
  scanHint.value = "扫描中…";
  const res = await runAutoScan({ force: true });
  const row = res.groups?.find((x) => x.id === group.value.id);
  scanHint.value = row
    ? row.status === "error"
      ? `失败：${row.error}`
      : `买 ${row.bought || 0} · 卖 ${row.sold || 0} · 候选 ${row.candidates || 0} 只`
    : res.skipped || "当前时段不可扫描";
}

const resetConfirming = ref(false);
let resetTimer = null;
function requestReset() {
  if (resetConfirming.value) {
    if (resetTimer) clearTimeout(resetTimer);
    resetTimer = null;
    resetConfirming.value = false;
    resetAccount(group.value.id);
    return;
  }
  resetConfirming.value = true;
  resetTimer = setTimeout(() => { resetConfirming.value = false; }, 5000);
}
onUnmounted(() => { if (resetTimer) clearTimeout(resetTimer); });

const group = computed(() => activeGroup.value || {});
const strategy = computed(() => group.value.strategy || {});
const auto = computed(() => group.value.auto || {});

function onStrategyUpdate(patch) {
  pa.updateStrategy(group.value.id, patch);
}

function onConfigInitialCash(value) {
  updateConfig(group.value.id, { initialCash: Number(value) });
}

function toggleAuto(enabled) {
  updateAuto(group.value.id, { enabled: Boolean(enabled) });
}

function setIntervalMs(value) {
  updateAuto(group.value.id, { intervalMs: Number(value) * 60 * 1000 });
}

function doExport() {
  const text = exportLedger();
  const ta = document.querySelector("#paper-ledger-export");
  if (ta) ta.value = text;
}

function doImport() {
  const ta = document.querySelector("#paper-ledger-import");
  const text = ta ? ta.value : "";
  const res = importLedger(text);
  window.alert(res.ok ? `导入成功：${res.counts.groups} 组` : res.reason);
  if (ta) ta.value = "";
}
</script>

<template>
  <div class="settings">
    <div class="panel">
      <div class="panel-title">自动交易</div>
      <div class="form-row">
        <label>自动交易</label>
        <input type="checkbox" :checked="auto.enabled" @change="toggleAuto($event.target.checked)" />
      </div>
      <div class="form-row">
        <label>扫描间隔（分钟）</label>
        <input type="number" min="1" max="30" :value="Math.round((auto.intervalMs || 300000) / 60000)" @change="setIntervalMs($event.target.value)" />
      </div>
      <div class="note">盘中定时扫描；午休只评分不下单。卖出规则（止盈/止损/持有到期）在下方策略参数里配置。</div>
      <div class="note" v-if="auto.screenerCount || auto.screenerError">
        问财候选 {{ auto.screenerCount || 0 }} 只<span v-if="auto.screenerError"> · {{ auto.screenerError }}</span>
      </div>
      <div class="form-row">
        <button class="ghost-btn" @click="scanNow">立即扫描一次</button>
        <span class="note">{{ scanHint }}</span>
      </div>
    </div>

    <div class="panel">
      <div class="panel-title">策略参数</div>
      <PaperStrategyForm :strategy="strategy" @update="onStrategyUpdate" />
    </div>

    <div class="panel">
      <div class="panel-title">账户配置</div>
      <div class="form-row">
        <label>初始资金</label>
        <input type="number" min="10000" :value="group.config?.initialCash" @change="onConfigInitialCash($event.target.value)" />
      </div>
      <div class="note">初始资金仅影响后续净值展示；已有交易时建议重置账户。</div>
      <button class="ghost-btn danger" :class="{ confirming: resetConfirming }" @click="requestReset">
        {{ resetConfirming ? "确认重置？再点一次" : "重置本组账户" }}
      </button>
    </div>

    <div class="panel">
      <div class="panel-title">账本导出 / 导入</div>
      <div class="form-row">
        <button class="ghost-btn" @click="doExport">导出</button>
      </div>
      <textarea id="paper-ledger-export" class="ledger" rows="4" readonly></textarea>
      <textarea id="paper-ledger-import" class="ledger" rows="4" placeholder="粘贴 v3 账本 JSON"></textarea>
      <div class="form-row">
        <button class="ghost-btn" @click="doImport">导入</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.settings {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.panel {
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  padding: 12px;
}
.panel-title {
  font-size: 12px;
  color: var(--text-muted);
  margin-bottom: 10px;
}
.form-row {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 8px;
  font-size: 12px;
  color: var(--text-secondary);
}
.form-row input[type="number"] {
  width: 120px;
  padding: 4px 6px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--card-bg);
  color: var(--text-primary);
  font-size: 12px;
}
.note {
  font-size: 11px;
  color: var(--text-muted);
  line-height: 1.5;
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
.ghost-btn.danger:hover,
.ghost-btn.danger.confirming {
  border-color: var(--danger-edge);
  background: var(--danger-bg);
  color: var(--danger-ink);
}
.ledger {
  width: 100%;
  box-sizing: border-box;
  margin: 6px 0;
  padding: 6px 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--card-bg);
  color: var(--text-secondary);
  font-size: 11px;
  font-family: monospace;
  resize: vertical;
}
</style>