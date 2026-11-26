<script setup>
/**
 * HotSelectModal.vue — 热榜选股面板（候选生成，不自动下单）
 *
 * 口径：移植 iblog `PaperSelectionService`——同花顺热榜前 N 只当候选池，多因子加权打分，
 * 过门槛才进候选。与 `PaperTradingModal` 的分工（PROJECT.md §7.35）：
 *   - 本面板**只产候选**：可以「加入自选」，也可以「查看」跳详情；
 *   - 买卖仍由用户在模拟盘里手动下，本面板不调用 `placeOrder`、不设定时器。
 *
 * 数据全部来自 `useHotSelect()`（单例，唯一真源）。本组件只做展示与阈值交互：
 *   - 缺失因子**如实列在每只票的「缺失」列**，不显示 0 分假值（§7.19/§7.26）
 *   - 选股分 ≠ 收益预测，页头与表头都固定披露
 *   - 数值一律走 `utils/format.js`，缺失渲染 `--`
 *
 * 打开流程：当日已有结果 → 直接显示缓存；没有 → 打开即跑一次（手动触发，不是定时任务）。
 */
import { computed, ref, watch } from "vue";

import { useHotSelect } from "../composables/useHotSelect.js";
import { fmtMoney, fmtNum, fmtPctOrDash, num, trendClass } from "../utils/format.js";

const props = defineProps({
  show: { type: Boolean, default: false },
});

const emit = defineEmits(["close", "open-detail"]);

const {
  config,
  status,
  busy,
  error,
  progress,
  candidates,
  skipped,
  scanned,
  universe,
  ranDate,
  savedAt,
  stale,
  warnings,
  sources,
  disclosure,
  run,
  saveConfig,
  hydrate,
  addCandidatesToPool,
  replacePoolWithCandidates,
} = useHotSelect();

/** 「覆盖自选」需要二次确认（与问财入池同一套谨慎口径：覆盖会清掉原有自选） */
const confirmReplace = ref(false);
/** 加入自选后的提示 */
const toast = ref("");

watch(
  () => props.show,
  (open) => {
    if (!open) {
      confirmReplace.value = false;
      toast.value = "";
      return;
    }
    const restored = hydrate();
    // 当日无结果才自动跑一次：用户点开面板本身就是一次显式触发
    if (!restored) run();
  },
  { immediate: true }
);

// ── 阈值交互 ─────────────────────────────────────────
function patch(partial) {
  saveConfig({ ...config.value, ...partial });
}

const minScore = computed({
  get: () => config.value.minScore,
  set: (v) => patch({ minScore: Number(v) }),
});
const universeSize = computed({
  get: () => config.value.universeSize,
  set: (v) => patch({ universeSize: Number(v) }),
});
const maxCandidates = computed({
  get: () => config.value.maxCandidates,
  set: (v) => patch({ maxCandidates: Number(v) }),
});

function toggleStrict() {
  patch({ strictFilters: !config.value.strictFilters });
}
function toggleRankUp() {
  patch({ requireHotRankUp: !config.value.requireHotRankUp });
}

// ── 展示辅助 ─────────────────────────────────────────
function closeModal() {
  emit("close");
}

function openDetail(code) {
  if (code) emit("open-detail", code);
}

/** 选股分色阶：只做视觉分层，不代表收益率 */
function scoreClass(score) {
  const n = num(score);
  if (n === null) return "";
  if (n >= 80) return "hs-score hs-score--high";
  if (n >= 60) return "hs-score hs-score--mid";
  return "hs-score hs-score--low";
}

/** 热榜名次变化：up/down/flat */
function rankClass(chg) {
  const n = num(chg);
  if (n === null) return "";
  return n > 0 ? "up" : n < 0 ? "down" : "flat";
}

function rankText(chg) {
  const n = num(chg);
  if (n === null) return "--";
  if (n === 0) return "持平";
  return n > 0 ? `升 ${n}` : `降 ${Math.abs(n)}`;
}

function hotOrderText(c) {
  const n = num(c?.hot?.order ?? c?.hot?.rank);
  return n === null ? "--" : `#${n}`;
}

/** 现价：优先实时报价；没有报价时退回日 K 收盘价并标注 */
function priceText(c) {
  const live = num(c?.quote?.price);
  if (live !== null) return live.toFixed(2);
  const close = num(c?.metrics?.close);
  return close === null ? "--" : close.toFixed(2) + " ";
}

function priceTag(c) {
  const live = num(c?.quote?.price);
  if (live !== null) return "";
  return num(c?.metrics?.close) === null ? "" : "收盘";
}

function changeText(c) {
  const v = num(c?.quote?.changePct);
  return v === null ? fmtPctOrDash(c?.metrics?.changePct) : fmtPctOrDash(v);
}

function changeValue(c) {
  const v = num(c?.quote?.changePct);
  return v === null ? num(c?.metrics?.changePct) : v;
}

function turnoverText(c) {
  const v = num(c?.quote?.turnoverRate);
  return v === null ? fmtPctOrDash(c?.metrics?.turnoverRate, 1) : fmtPctOrDash(v, 1);
}

function floatCapText(c) {
  const v = num(c?.quote?.floatCap) ?? num(c?.metrics?.floatCap);
  return v === null || v <= 0 ? "--" : v.toFixed(0) + "亿";
}

function moneyText(c) {
  const v = num(c?.metrics?.mainNetInflow);
  return v === null ? "--" : fmtMoney(v);
}

function moneyPctText(c) {
  const v = num(c?.metrics?.mainNetPct);
  return v === null ? "" : `（占 ${fmtPctOrDash(v, 1)}）`;
}

const progressText = computed(() => {
  const { done, total } = progress.value || {};
  if (!total) return "";
  return `${done}/${total}`;
});

const savedAtText = computed(() => {
  const t = num(savedAt);
  if (t === null || !t) return "--";
  const d = new Date(t);
  const pad = (x) => String(x).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
});

const sourceText = computed(() => {
  const s = sources.value || {};
  return `热榜 ${s.hotList || 0} · 行情 ${s.quotes || 0} · 日K ${s.bars || 0} · 资金流 ${s.moneyFlow || 0}（失败 ${s.moneyFlowFailed || 0}） · 分时 ${s.intraday || 0}`;
});

function addAll() {
  const added = addCandidatesToPool();
  toast.value = added && added.length ? `已加入自选 ${added.length} 只` : "候选已在自选中，未新增";
}

function replaceAll() {
  if (!confirmReplace.value) {
    confirmReplace.value = true;
    toast.value = "再次点击确认：将清空原有自选，只保留本次候选";
    return;
  }
  replacePoolWithCandidates();
  confirmReplace.value = false;
  toast.value = "已用本次候选覆盖自选";
}

function addOne(c) {
  const added = addCandidatesToPool([c.code]);
  toast.value = added && added.length ? `已加入自选：${c.name || c.code}` : "该股已在自选中";
}
</script>

<template>
  <div v-if="show" class="modal-overlay" @click.self="closeModal">
    <div class="modal-container hs-container">
      <div class="modal-header">
        <div class="modal-header-left">
          <span class="modal-title">热榜选股</span>
          <span class="hs-subtitle">热榜 × 技术 × 资金 打分，只产候选</span>
        </div>
        <button class="modal-close" title="关闭" @click="closeModal">×</button>
      </div>

      <div class="modal-body">
        <!-- 口径披露（固定显示） -->
        <section class="hs-box hs-calibre">
          <p class="hs-box-title">口径（必读）</p>
          <ul class="hs-list">
            <li>{{ disclosure }}</li>
            <li>
              候选池 = 同花顺热榜前 {{ config.universeSize }} 只（不做全市场扫描，避免 5000+ 只逐票拉日 K 被上游限流）；
              ST 一律剔除。
            </li>
            <li>
              各因子来自日 K、实时行情、主力资金与分时均价线；<b>缺失的因子不计分也不补 0</b>，
              会列在该股「缺失」列——分数偏低是数据缺失造成的，不等于票差。
            </li>
            <li>没有个股新闻情绪、股东户数、竞价换手率数据源，这三项 iblog 有、本项目没有，故不参与打分。</li>
          </ul>
        </section>

        <!-- 阈值 -->
        <section class="hs-box">
          <div class="hs-controls">
            <label class="hs-control">
              <span>入选门槛 <b>{{ config.minScore }}</b> 分</span>
              <input v-model.number="minScore" type="range" min="40" max="120" step="5" />
            </label>
            <label class="hs-control">
              <span>候选池 <b>{{ config.universeSize }}</b> 只</span>
              <input v-model.number="universeSize" type="range" min="10" max="50" step="5" />
            </label>
            <label class="hs-control">
              <span>最多返回 <b>{{ config.maxCandidates }}</b> 只</span>
              <input v-model.number="maxCandidates" type="range" min="1" max="10" step="1" />
            </label>
            <label class="hs-switch" :class="{ on: config.strictFilters }">
              <input type="checkbox" :checked="config.strictFilters" @change="toggleStrict" />
              <span>严格过滤（今开/量比/均线/市值/近期涨停一票否决）</span>
            </label>
            <label class="hs-switch" :class="{ on: config.requireHotRankUp }">
              <input type="checkbox" :checked="config.requireHotRankUp" @change="toggleRankUp" />
              <span>只留热榜名次上升</span>
            </label>
          </div>
          <div class="hs-runbar">
            <button class="hs-btn hs-btn--primary" :disabled="busy" @click="run({ force: true })">
              {{ busy ? `选股中 ${progressText}` : stale ? "参数已变，重新选股" : "重新选股" }}
            </button>
            <span v-if="stale" class="hs-hint hs-hint--warn">参数已改，当前列表仍是旧参数的结果</span>
          </div>
        </section>

        <!-- 状态 / 披露 -->
        <section class="hs-box">
          <p class="hs-status">
            <span>扫描 {{ scanned }} / 池 {{ universe }} · 候选 {{ candidates.length }} 只</span>
            <span class="hs-dim">结果 {{ ranDate || "--" }} {{ savedAtText }}</span>
          </p>
          <p class="hs-dim hs-small">{{ sourceText }}</p>
          <p v-if="error" class="hs-error">选股失败：{{ error }}<template v-if="candidates.length">（下方保留上一次结果）</template></p>
          <ul v-if="warnings.length" class="hs-list hs-warn-list">
            <li v-for="(w, i) in warnings" :key="i">{{ w }}</li>
          </ul>
        </section>

        <!-- 候选表 -->
        <section class="hs-box hs-table-box">
          <table class="hs-table">
            <colgroup>
              <col style="width: 132px" />
              <col style="width: 62px" />
              <col style="width: 68px" />
              <col />
              <col style="width: 176px" />
              <col style="width: 74px" />
              <col style="width: 72px" />
              <col style="width: 62px" />
              <col style="width: 84px" />
              <col style="width: 110px" />
              <col style="width: 82px" />
            </colgroup>
            <thead>
              <tr>
                <th>代码 / 名称</th>
                <th>热榜</th>
                <th>选股分</th>
                <th>命中理由</th>
                <th>缺失</th>
                <th>现价</th>
                <th>涨幅</th>
                <th>换手</th>
                <th>流通市值</th>
                <th>主力净流入</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="!candidates.length" class="hs-empty-row">
                <td colspan="11">
                  <template v-if="busy">正在选股…</template>
                  <template v-else-if="status === 'error'">本次没有跑出结果（见上方失败原因）</template>
                  <template v-else>没有候选过门槛：可下调入选门槛，或等热榜与技术面更配合时再跑</template>
                </td>
              </tr>
              <tr v-for="c in candidates" :key="c.code" class="hs-row">
                <td>
                  <button class="hs-code" @click="openDetail(c.code)">{{ c.code }}</button>
                  <span class="hs-name">{{ c.name }}</span>
                </td>
                <td>
                  <span class="hs-rank">{{ hotOrderText(c) }}</span>
                  <span class="hs-rank-chg" :class="rankClass(c.metrics?.hotRankChg)">
                    {{ rankText(c.metrics?.hotRankChg) }}
                  </span>
                </td>
                <td><span :class="scoreClass(c.score)">{{ c.score }}</span></td>
                <td>
                  <div class="hs-tags">
                    <span v-for="(r, i) in c.reasons" :key="i" class="hs-tag">{{ r }}</span>
                  </div>
                </td>
                <td>
                  <div class="hs-tags">
                    <span v-for="(m, i) in c.missing" :key="i" class="hs-tag hs-tag--miss">{{ m }}</span>
                    <span v-if="!c.missing?.length" class="hs-dim">--</span>
                  </div>
                </td>
                <td>
                  {{ priceText(c) }}
                  <span v-if="priceTag(c)" class="hs-dim hs-small">{{ priceTag(c) }}</span>
                </td>
                <td :class="trendClass(changeValue(c))">{{ changeText(c) }}</td>
                <td>{{ turnoverText(c) }}</td>
                <td>{{ floatCapText(c) }}</td>
                <td>
                  <span :class="trendClass(c.metrics?.mainNetInflow)">{{ moneyText(c) }}</span>
                  <span class="hs-dim hs-small">{{ moneyPctText(c) }}</span>
                </td>
                <td class="hs-ops">
                  <button class="hs-btn hs-btn--mini" @click="addOne(c)">加入自选</button>
                </td>
              </tr>
            </tbody>
          </table>
        </section>

        <!-- 落选明细 -->
        <details v-if="skipped.length" class="hs-box hs-skipped">
          <summary>落选明细（{{ skipped.length }} 只）</summary>
          <ul class="hs-list">
            <li v-for="(s, i) in skipped" :key="i">
              <span class="hs-mono">{{ s.code }}</span> {{ s.name }} — {{ s.reason }}
            </li>
          </ul>
        </details>

        <p v-if="toast" class="hs-toast">{{ toast }}</p>
      </div>

      <div class="modal-footer hs-footer">
        <span class="hs-dim hs-small">选股分高低只表示「命中因子多少」，与收益率无关</span>
        <div class="hs-footer-actions">
          <button class="hs-btn" :disabled="!candidates.length" @click="addAll">候选加入自选</button>
          <button
            class="hs-btn"
            :class="{ 'hs-btn--danger': confirmReplace }"
            :disabled="!candidates.length"
            @click="replaceAll"
          >
            {{ confirmReplace ? "确认覆盖自选" : "覆盖自选" }}
          </button>
          <button class="hs-btn hs-btn--primary" @click="closeModal">关闭</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* 用项目浅色令牌（--card-bg / --fog / --border / --text-* / --red / --green）。
   之前误用了 --panel-bg / --text-dim / --accent 这些不存在的变量，全部落到深色 fallback：
   表头变黑条、按钮白底白字看不见。这里统一改回设计系统。 */

.hs-container {
  width: min(1240px, 96vw);
  max-height: 92vh;
  display: flex;
  flex-direction: column;
}
.hs-subtitle {
  margin-left: 10px;
  font-size: 12px;
  color: var(--text-muted);
}
.hs-container .modal-body {
  overflow-y: auto;
  padding: 14px 16px 8px;
}

/* ── 分区卡片 ─────────────────────────────── */
.hs-box {
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--card-bg);
  padding: 12px 14px;
  margin-bottom: 10px;
}
.hs-box-title {
  margin: 0 0 6px;
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.02em;
  color: var(--text-secondary);
}
.hs-calibre {
  font-size: 12px;
  line-height: 1.7;
  color: var(--text-secondary);
}
.hs-calibre li:first-child {
  color: var(--text-primary);
  font-weight: 600;
}
.hs-list {
  margin: 0;
  padding-left: 18px;
  font-size: 12px;
  line-height: 1.7;
}
.hs-warn-list {
  margin-top: 8px;
  padding: 6px 10px 6px 24px;
  border-radius: var(--radius-xs);
  background: var(--warn-bg);
  color: var(--warn-ink);
  line-height: 1.6;
}

/* ── 阈值区 ───────────────────────────────── */
.hs-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px 18px;
}
.hs-control {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  min-width: 180px;
  color: var(--text-secondary);
}
.hs-control b {
  color: var(--text-primary);
  font-variant-numeric: tabular-nums;
}
.hs-control input[type="range"] {
  width: 180px;
  accent-color: var(--rust);
  cursor: pointer;
}
.hs-switch {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  font-size: 12px;
  color: var(--text-secondary);
  background: var(--card-bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-full);
  cursor: pointer;
  user-select: none;
  transition: var(--transition-fast);
}
.hs-switch:hover {
  border-color: var(--dove);
}
.hs-switch input {
  appearance: none;
  width: 12px;
  height: 12px;
  margin: 0;
  border: 1px solid var(--dove);
  border-radius: 3px;
  background: var(--card-bg);
  cursor: pointer;
  flex-shrink: 0;
}
.hs-switch input:checked {
  background: var(--rust);
  border-color: var(--rust);
}
.hs-switch.on {
  border-color: var(--rust);
  background: var(--apricot-wash);
  color: var(--rust);
  font-weight: 600;
}
.hs-runbar {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 10px;
}
.hs-hint {
  font-size: 12px;
  color: var(--text-muted);
}
.hs-hint--warn {
  color: var(--warn-ink);
}

/* ── 状态区 ───────────────────────────────── */
.hs-status {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  margin: 0;
  font-size: 12px;
  color: var(--text-primary);
}
.hs-status .hs-dim {
  font-variant-numeric: tabular-nums;
}
.hs-dim {
  color: var(--text-muted);
}
.hs-small {
  font-size: 11px;
}
/* 单元格里的副信息（「收盘」标记、资金占比）单独占一行，避免把数字列挤散 */
.hs-table td .hs-small {
  display: block;
  margin-top: 1px;
  font-variant-numeric: tabular-nums;
}
.hs-error {
  margin: 8px 0 0;
  padding: 6px 10px;
  border-radius: var(--radius-xs);
  background: var(--danger-bg);
  color: var(--danger-ink);
  font-size: 12px;
  line-height: 1.6;
}

/* ── 候选表 ───────────────────────────────── */
.hs-table-box {
  padding: 0;
  max-height: min(52vh, 560px);
  overflow: auto;
}
.hs-table {
  width: 100%;
  min-width: 1000px;
  border-collapse: separate;
  border-spacing: 0;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.hs-table thead th {
  position: sticky;
  top: 0;
  z-index: 2;
  padding: 8px 10px;
  text-align: left;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.02em;
  white-space: nowrap;
  color: var(--text-muted);
  background: var(--fog);
  border-bottom: 1px solid var(--border);
}
.hs-table tbody td {
  padding: 8px 10px;
  text-align: left;
  vertical-align: top;
  border-bottom: 1px solid var(--border-light);
}
.hs-table tbody tr:last-child td {
  border-bottom: none;
}
.hs-table tbody tr:hover td {
  background: var(--hover-bg);
}
/* 热榜 / 选股分居中，价格类数字右对齐 */
.hs-table th:nth-child(2),
.hs-table td:nth-child(2),
.hs-table th:nth-child(3),
.hs-table td:nth-child(3) {
  text-align: center;
}
.hs-table th:nth-child(n + 6):nth-child(-n + 10),
.hs-table td:nth-child(n + 6):nth-child(-n + 10),
.hs-table th:last-child,
.hs-table td:last-child {
  text-align: right;
}
.hs-empty-row td {
  padding: 28px 10px;
  text-align: center;
  color: var(--text-muted);
}

/* ── 单元格内容 ───────────────────────────── */
.hs-code {
  padding: 0;
  border: none;
  background: none;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  color: var(--rust);
  cursor: pointer;
}
.hs-code:hover {
  text-decoration: underline;
}
.hs-name {
  display: block;
  margin-top: 2px;
  color: var(--text-primary);
}
.hs-rank {
  font-weight: 600;
  color: var(--text-primary);
}
.hs-rank-chg {
  display: block;
  margin-top: 1px;
  font-size: 11px;
}
.up {
  color: var(--red);
}
.down {
  color: var(--green);
}
.flat {
  color: var(--text-muted);
}
.hs-score {
  display: inline-block;
  min-width: 46px;
  padding: 2px 6px;
  border-radius: var(--radius-xs);
  background: var(--fog);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  font-weight: 700;
  text-align: center;
}
.hs-score--high {
  color: var(--red);
  background: var(--red-bg);
}
.hs-score--mid {
  color: var(--text-primary);
}
.hs-score--low {
  color: var(--text-muted);
}
.hs-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 3px 4px;
}
.hs-tag {
  padding: 0 5px;
  border-radius: 4px;
  border: 1px solid var(--border-light);
  background: var(--fog);
  color: var(--text-primary);
  font-size: 10.5px;
  line-height: 1.6;
  white-space: nowrap;
}
/* 缺失因子：虚线框 + 弱化文字，一眼区别于「命中」 */
.hs-tag--miss {
  border-style: dashed;
  border-color: var(--border);
  background: transparent;
  color: var(--text-muted);
}

/* ── 按钮 ────────────────────────────────── */
.hs-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--border);
  background: var(--card-bg);
  color: var(--text-primary);
  font-size: 12px;
  cursor: pointer;
  transition: var(--transition-fast);
}
.hs-btn:hover:not(:disabled) {
  background: var(--hover-bg);
}
.hs-btn:active:not(:disabled) {
  background: var(--active-bg);
}
.hs-btn--primary:active:not(:disabled) {
  filter: brightness(0.82);
}
.hs-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.hs-btn--primary {
  border-color: var(--rust);
  background: var(--rust);
  color: var(--white);
  font-weight: 600;
}
.hs-btn--primary:hover:not(:disabled) {
  filter: brightness(0.9);
}
.hs-btn--danger {
  border-color: var(--danger-ink);
  background: var(--danger-bg);
  color: var(--danger-ink);
}
.hs-btn--mini {
  padding: 3px 8px;
  font-size: 11px;
  color: var(--rust);
  border-color: var(--border);
}
.hs-btn--mini:hover:not(:disabled) {
  background: var(--apricot-wash);
}

/* ── 落选明细 / 提示 ─────────────────────── */
.hs-skipped summary {
  font-size: 12px;
  color: var(--text-secondary);
  cursor: pointer;
  user-select: none;
}
.hs-skipped .hs-list {
  margin-top: 8px;
  color: var(--text-secondary);
}
.hs-mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  color: var(--text-primary);
}
.hs-toast {
  display: inline-block;
  margin: 0 0 8px;
  padding: 4px 10px;
  border-radius: var(--radius-full);
  background: var(--apricot-wash);
  color: var(--rust);
  font-size: 12px;
}

/* ── 底栏 ────────────────────────────────── */
.hs-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 16px;
  background: var(--card-bg);
  border-top: 1px solid var(--border);
}
.hs-footer-actions {
  display: flex;
  gap: 8px;
}
</style>
