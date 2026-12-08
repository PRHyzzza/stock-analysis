<script setup>
/**
 * PaperTradingModal.vue — 模拟盘多分组面板（shell）
 *
 * 模型：每组一个独立子账户；用户手动买卖，或每组开启「盘中定时自动交易」。
 * 自动交易 = 按策略打分买入 + 按止盈/止损/持有到期规则卖出；break 只评分不下单。
 *
 * 口径如实披露（面板底部常显）：
 *   - 连续竞价：成交价 = 下单那刻最新价 ± 单边滑点，夹在当日高低与涨跌停之间
 *   - 盘后固定价格交易（15:05–15:30）：成交价 = 当日收盘价，不加滑点
 *   - 涨停不可买、跌停不可卖；A 股 T+1；费用全额计入
 *   - 自动买卖用同一套成交口径；复盘只是统计，不构成投资建议
 */
import { ref, computed, watch, onUnmounted } from "vue";
import { usePaperAccount } from "../composables/usePaperAccount.js";
import { effectiveInterval } from "../utils/refreshInterval.js";
import PaperGroupSidebar from "./paper/PaperGroupSidebar.vue";
import PaperOverviewTab from "./paper/PaperOverviewTab.vue";
import PaperPositionsTab from "./paper/PaperPositionsTab.vue";
import PaperTradesTab from "./paper/PaperTradesTab.vue";
import PaperReviewTab from "./paper/PaperReviewTab.vue";
import PaperPoolTab from "./paper/PaperPoolTab.vue";
import PaperSettingsTab from "./paper/PaperSettingsTab.vue";

const props = defineProps({
  show: { type: Boolean, default: false },
});
const emit = defineEmits(["close", "open-detail"]);

const pa = usePaperAccount();
const {
  account,
  groups,
  activeGroupId,
  pool,
  summary,
  positionRows,
  missingPrices,
  refreshStatus,
  refreshPrices,
  refreshNav,
  reloadPool,
  selectGroup,
  createGroup,
  deleteGroup,
  renameGroup,
} = pa;

const TABS = [
  { id: "overview", label: "总览" },
  { id: "positions", label: "持仓" },
  { id: "trades", label: "成交" },
  { id: "review", label: "复盘" },
  { id: "pool", label: "自选" },
  { id: "settings", label: "设置" },
];
const tab = ref("overview");

const sessionLabel = computed(() => {
  const s = pa.marketStatus.value;
  if (!s) return "交易时段未知";
  if (s.state === "open") return "连续竞价";
  if (s.state === "break") return "午间休市";
  if (s.state === "pre") return "未开盘";
  if (s.state === "post") return pa.afterHoursInfo.value?.available ? "盘后固定价" : "已收盘";
  return "休市";
});

function onSelect(id) {
  selectGroup(id);
  tab.value = "overview";
}

function onCreate(name, initialCash) {
  const n = String(name ?? "").trim();
  if (!n) return;
  createGroup({ name: n, initialCash });
}

function onRemove(id) {
  if (groups.value.length <= 1) return;
  deleteGroup(id);
}

function onRename(id, name) {
  const n = String(name ?? "").trim();
  if (n) renameGroup(id, n);
}

let timer = null;
function schedule() {
  if (timer) clearInterval(timer);
  timer = setInterval(() => {
    refreshStatus();
    if ((account.value?.positions || []).length) refreshPrices();
  }, effectiveInterval(60 * 1000));
}

watch(
  () => props.show,
  async (show) => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (!show) return;
    reloadPool();
    refreshStatus();
    await refreshPrices();
    await refreshNav();
    schedule();
  },
  { immediate: true }
);

onUnmounted(() => {
  if (timer) clearInterval(timer);
});
</script>

<template>
  <Teleport to="body">
    <div v-if="show" class="modal-overlay" @click.self="emit('close')">
      <div class="modal-container paper-container">
        <div class="modal-header">
          <div class="modal-header-left">
            <div class="modal-title">模拟盘</div>
            <span class="mode-pill">多组 · 自动交易</span>
            <span class="session-pill">{{ sessionLabel }}</span>
          </div>
          <div class="modal-header-actions">
            <button class="modal-close" title="关闭" aria-label="关闭" @click="emit('close')">
              <svg width="18" height="18" viewBox="0 0 18 18" fill="none">
                <path d="M4 4L14 14M14 4L4 14" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
              </svg>
            </button>
          </div>
        </div>

        <div class="modal-body">
          <div class="paper-layout">
            <PaperGroupSidebar
              :groups="groups"
              :active-group-id="activeGroupId"
              @select="onSelect"
              @create="onCreate"
              @remove="onRemove"
              @rename="onRename"
            />
            <div class="paper-main">
              <div class="metric-strip">
                <span>权益 <b>{{ summary.equity != null ? summary.equity.toFixed(2) : "--" }}</b></span>
                <span>现金 <b>{{ summary.cash != null ? summary.cash.toFixed(2) : "--" }}</b></span>
                <span>持仓 <b>{{ positionRows.length }}</b></span>
                <span>成交 <b>{{ account.trades.length }}</b></span>
                <span v-if="missingPrices.length" class="muted">{{ missingPrices.length }} 只缺报价</span>
              </div>

              <div class="tabs" role="tablist">
                <button
                  v-for="t in TABS"
                  :key="t.id"
                  class="tab-btn"
                  :class="{ active: tab === t.id }"
                  role="tab"
                  :aria-selected="tab === t.id"
                  @click="tab = t.id"
                >
                  {{ t.label }}
                </button>
              </div>

              <div class="tab-body">
                <PaperOverviewTab v-if="tab === 'overview'" @open-detail="emit('open-detail', $event)" />
                <PaperPositionsTab v-else-if="tab === 'positions'" @open-detail="emit('open-detail', $event)" />
                <PaperTradesTab v-else-if="tab === 'trades'" @open-detail="emit('open-detail', $event)" />
                <PaperReviewTab v-else-if="tab === 'review'" />
                <PaperPoolTab v-else-if="tab === 'pool'" @open-detail="emit('open-detail', $event)" />
                <PaperSettingsTab v-else-if="tab === 'settings'" />
              </div>
            </div>
          </div>
        </div>

        <div class="paper-disclaimer">
          自动交易含策略买入与止盈/止损/持有到期卖出（规则可逐组关闭）；break 时段只评分不下单。
          成交按当时最新价 ± 滑点（盘后固定价按收盘价），含全额费用，A 股 T+1；涨跌停不成交。复盘与打分只做统计，不构成投资建议。
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.paper-container {
  width: 1080px;
  max-width: 96vw;
  height: 82vh;
  max-height: 88vh;
}
.mode-pill,
.session-pill {
  font-size: 12px;
  padding: 2px 10px;
  border-radius: var(--radius-full);
  background: var(--fog);
  color: var(--text-secondary);
}
.session-pill {
  color: var(--rust);
  background: var(--apricot-wash);
}
.paper-layout {
  display: flex;
  flex: 1;
  min-height: 0;
}
.paper-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.metric-strip {
  display: flex;
  gap: 18px;
  padding: 10px 18px 0;
  font-size: 13px;
  color: var(--text-secondary);
}
.metric-strip b {
  color: var(--text-primary);
  font-weight: 600;
}
.muted {
  color: var(--text-muted);
}
.tabs {
  display: flex;
  gap: 2px;
  padding: 8px 18px 0;
  border-bottom: 1px solid var(--border-light);
}
.tab-btn {
  border: none;
  background: none;
  padding: 8px 12px;
  cursor: pointer;
  font-size: 13px;
  color: var(--text-secondary);
  border-bottom: 2px solid transparent;
}
.tab-btn.active {
  color: var(--rust);
  border-bottom-color: var(--rust);
}
.tab-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0 18px 16px;
}
.tab-body > :deep(*:first-child) {
  margin-top: 14px;
}
.paper-disclaimer {
  flex-shrink: 0;
  padding: 8px 18px;
  border-top: 1px solid var(--border-light);
  background: var(--fog);
  font-size: 11px;
  line-height: 1.5;
  color: var(--text-muted);
}
</style>