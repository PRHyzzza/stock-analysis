<script setup>
/**
 * IchimokuScreenerModal.vue — 一目均衡表「三役好転」选股
 *
 * 候选池：本地历史库日 K（默认，零网络）或自选池（不足 78 根时逐只补拉远端）。
 * 只做形态筛选：三役 = 转换线>基准线 + 迟行>26 根前收盘 + 价格在云上。
 * 结果按「好転 > 刚转 > 2/3 间近」排序，并逐只披露数据截止日；
 * 形态描述不是买卖建议，不自动加自选、不下单。
 */
import { computed, ref, watch } from "vue";
import {
  ICHIMOKU_MIN_BARS,
  useIchimokuScreener,
} from "../composables/useIchimokuScreener.js";
import { usePaperAccount } from "../composables/usePaperAccount.js";
import { fmtNum, fmtPctOrDash, trendClass } from "../utils/format.js";

const props = defineProps({
  show: { type: Boolean, default: false },
  watchlist: { type: Array, default: () => [] },
});

const emit = defineEmits(["close", "select-stock", "add-watchlist"]);

/** 模拟盘账户是单例：主窗口与这里共享同一份自选池 */
const paper = usePaperAccount();

const {
  results,
  skipped,
  failed,
  scanning,
  progress,
  error,
  summary,
  scannedAt,
  mode,
  dumpSyncing,
  dumpProgress,
  dumpSummary,
  scanDb,
  scanWatchlist,
  syncMarketDump,
  cancel,
} = useIchimokuScreener();

/** 扫描来源：本地库 / 自选池（点「扫描」才真正取数） */
const source = ref("db");
/** 结果筛选：默认只看三役好転 */
const filter = ref("bullish");
/** 第二层质量筛选开关：默认开启，叠加在三役/刚转/2·3 之上 */
const qualityOnly = ref(true);

const QUALITY_LABELS = {
  data: "数据",
  price: "价格",
  liquidity: "流动性",
  noChase: "不追高",
  cloudThickness: "云厚",
  ma: "均线",
  macd: "MACD",
  volume: "量能",
  relative: "相对强度",
};

const nameMap = computed(() =>
  Object.fromEntries(
    (props.watchlist || []).filter((s) => s?.code).map((s) => [s.code, s.name || ""])
  )
);

const filters = computed(() => {
  const rows = results.value;
  return [
    { id: "bullish", label: "三役好転", n: rows.filter((r) => r.bullish).length },
    { id: "fresh", label: "刚转", n: rows.filter((r) => r.fresh).length },
    { id: "near", label: "2/3 间近", n: rows.filter((r) => r.count === 2).length },
    { id: "all", label: "全部", n: rows.length },
  ];
});

/** 先按三役/刚转/2·3 档位取基础集合，再叠加质量开关 */
const baseFiltered = computed(() => {
  const rows = results.value;
  if (filter.value === "bullish") return rows.filter((r) => r.bullish);
  if (filter.value === "fresh") return rows.filter((r) => r.fresh);
  if (filter.value === "near") return rows.filter((r) => r.count === 2);
  return rows;
});

const filtered = computed(() =>
  qualityOnly.value
    ? baseFiltered.value.filter((r) => r.quality?.pass)
    : baseFiltered.value
);

/** 质量通过数随当前档位变化，避免「三役 342 / 质量 86」被误读成 86/342 */
const qualityCount = computed(
  () => baseFiltered.value.filter((r) => r.quality?.pass).length
);

/** 质量漏斗：从全结果依次累计，明细放在 details 里，避免挤压主表 */
const qualityFunnel = computed(() => {
  const keys = Object.keys(QUALITY_LABELS);
  let stage = results.value;
  const out = [];
  for (const key of keys) {
    stage = stage.filter((r) => r.quality?.checks?.[key]?.pass !== false);
    out.push({ key, label: QUALITY_LABELS[key], n: stage.length });
  }
  return out;
});

/** 单次最多渲染多少行：全市场「全部」可达 5,000+，不把整表一次性塞进 DOM */
const DISPLAY_MAX = 400;
const visible = computed(() => filtered.value.slice(0, DISPLAY_MAX));

const progressPct = computed(() => {
  const { done, total } = progress.value;
  if (!total) return 0;
  return Math.min(100, Math.round((done / total) * 100));
});

const scanLabel = computed(() => {
  if (scanning.value) return `扫描中 ${progress.value.done}/${progress.value.total}`;
  return "扫描";
});

const dumpPct = computed(() => {
  const { done, total } = dumpProgress.value;
  if (!total) return 0;
  return Math.min(100, Math.round((done / total) * 100));
});

const dumpLabel = computed(() => {
  if (!dumpSyncing.value) return "同步全市场日K";
  const phase = dumpProgress.value.phase === "import" ? "导入" : "下载";
  return dumpProgress.value.total ? `${phase} ${dumpPct.value}%` : phase;
});

const dumpText = computed(() => {
  const s = dumpSummary.value;
  if (!s || dumpSyncing.value) return "";
  const rows = s.rows >= 10000 ? `${Math.round(s.rows / 10000)} 万根` : `${s.rows} 根`;
  return `已同步 ${s.codes} 只 / ${rows}，截至 ${s.lastDate}`;
});

// ── 批量加入自选 / 模拟盘 ──────────────────────────────
const selected = ref([]);
const selectedSet = computed(() => new Set(selected.value));
const selectedRows = computed(() => results.value.filter((r) => selectedSet.value.has(r.code)));
const batchHint = ref("");

const watchlistSet = computed(
  () => new Set((props.watchlist || []).map((s) => s.code))
);
const paperSet = computed(() => new Set((paper.pool.value || []).map((p) => p.code)));

const allVisibleSelected = computed(
  () => visible.value.length > 0 && visible.value.every((r) => selectedSet.value.has(r.code))
);

function clearSelection() {
  selected.value = [];
  batchHint.value = "";
}

function toggleRow(code) {
  selected.value = selectedSet.value.has(code)
    ? selected.value.filter((c) => c !== code)
    : [...selected.value, code];
  batchHint.value = "";
}

function toggleSelectVisible() {
  const codes = visible.value.map((r) => r.code);
  if (allVisibleSelected.value) {
    const page = new Set(codes);
    selected.value = selected.value.filter((c) => !page.has(c));
  } else {
    selected.value = [...new Set([...selected.value, ...codes])];
  }
  batchHint.value = "";
}

/** 加入自选：只发事件，自选列表由 App 的唯一实例维护（useWatchlist 不是单例） */
function addSelectedToWatchlist() {
  const picks = selectedRows.value;
  if (!picks.length) return;
  const addable = picks.filter((r) => !watchlistSet.value.has(r.code));
  if (!addable.length) {
    batchHint.value = "选中的标的都已在自选";
    return;
  }
  emit(
    "add-watchlist",
    addable.map((r) => ({
      code: r.code,
      name: r.name || r.code,
      price: r.price,
      changePct: r.changePct,
    }))
  );
  batchHint.value =
    `已加入自选 ${addable.length} 只` +
    (picks.length > addable.length ? `，已在自选 ${picks.length - addable.length} 只` : "");
  selected.value = [];
}

/** 加入模拟盘自选：模拟盘单例直接写池，立即拿到实际入池数 */
function addSelectedToPaper() {
  const picks = selectedRows.value;
  if (!picks.length) return;
  const aShares = picks.filter((r) => /^\d{6}$/.test(r.code));
  const hkSkipped = picks.length - aShares.length;
  const existing = aShares.filter((r) => paperSet.value.has(r.code)).length;
  const added = paper.addToPool(
    aShares.map((r) => ({ code: r.code, name: r.name || r.code, source: "ichimoku" }))
  );
  const parts = [];
  if (added.length) parts.push(`已加入模拟盘自选 ${added.length} 只`);
  else parts.push("选中的 A 股都已在模拟盘自选");
  if (existing) parts.push(`已在池 ${existing} 只`);
  if (hkSkipped) parts.push(`港股 ${hkSkipped} 只不入池`);
  batchHint.value = parts.join("，");
  if (added.length) selected.value = [];
}

const hasResults = computed(() => results.value.length > 0);
const dbEmpty = computed(
  () =>
    source.value === "db" &&
    !scanning.value &&
    !hasResults.value &&
    summary.value.total === 0 &&
    !error.value
);
const nothingReady = computed(
  () => !scanning.value && !hasResults.value && summary.value.total > 0
);
const watchlistEmpty = computed(
  () => source.value === "watchlist" && !(props.watchlist || []).length
);

/** 首次打开自动扫本地库；之后再打开保留上次结果，点「扫描」才重算 */
watch(
  () => props.show,
  (show) => {
    if (show && !scannedAt.value && !scanning.value) {
      source.value = "db";
      selected.value = [];
      batchHint.value = "";
      scanDb({ nameMap: nameMap.value });
    }
  }
);

function runScan() {
  if (scanning.value || dumpSyncing.value) return;
  selected.value = [];
  batchHint.value = "";
  if (source.value === "db") scanDb({ nameMap: nameMap.value });
  else scanWatchlist(props.watchlist);
}

function closeModal() {
  cancel();
  emit("close");
}

function openStock(row) {
  emit("select-stock", {
    code: row.code,
    name: row.name || row.code,
    price: row.price,
    changePct: row.changePct,
  });
  closeModal();
}

/** 缺项：用文字写明哪一项没满足，而不是只给 2/3 */
function missingText(row) {
  const miss = [];
  if (!row.tenkanAbove) miss.push("转换线在基准线下");
  if (!row.chikouAbove) miss.push("迟行在 26 根前收盘下");
  if (!row.aboveCloud) miss.push(row.cloudPosition === "inside" ? "价格在云中" : "价格在云下");
  return miss.length ? miss.join(" · ") : "—";
}

function qualityText(row) {
  const q = row.quality;
  if (!q) return "—";
  if (q.pass) return "通过";
  const first = q.reasons[0] || "未通过";
  return q.reasons.length > 1 ? `${first} 等 ${q.reasons.length} 项` : first;
}

function qualityTitle(row) {
  const q = row.quality;
  if (!q || q.pass) return "";
  return q.reasons.join("\n");
}

function turnText(row) {
  if (!row.bullish || row.bullishBarsAgo == null) return "—";
  const n = row.bullishBarsAgo;
  if (n === 0) return row.sinceConfirmed ? "本根刚转" : "数据首根即好転";
  if (!row.sinceConfirmed) return `至少 ${n} 根前`;
  return row.fresh ? `刚转 ${n} 根前` : `${n} 根前`;
}

function cloudText(row) {
  const pos =
    row.cloudPosition === "above" ? "云上" : row.cloudPosition === "below" ? "云下" : "云中";
  return `${pos} · ${row.cloudBullish ? "阳云" : "阴云"}`;
}

function roleClass(row) {
  if (row.count === 3) return "is-bull";
  if (row.count === 2) return "is-near";
  return "is-muted";
}

function biasClass(row) {
  return row.bias === "看多" ? "up" : row.bias === "看空" ? "down" : "is-muted";
}

function fmtTime(d) {
  if (!d) return "";
  const h = String(d.getHours()).padStart(2, "0");
  const m = String(d.getMinutes()).padStart(2, "0");
  return `${h}:${m}`;
}
</script>

<template>
  <Teleport to="body">
    <div v-if="show" class="modal-overlay" @click.self="closeModal">
      <div class="modal-container">
        <div class="modal-header">
          <div class="modal-header-left">
            <svg
              width="20"
              height="20"
              viewBox="0 0 20 20"
              fill="none"
              stroke="var(--ink)"
              stroke-width="1.5"
            >
              <path d="M2 13h4M2 10h7M2 7h5" stroke-linecap="round" />
              <path d="M8 5h4l-2 3h4l-4 7-2-3H6z" stroke-linejoin="round" />
            </svg>
            <span class="modal-title">一目选股</span>
            <span class="screener-badge">三役好転</span>
          </div>
          <button class="modal-close" title="关闭" @click="closeModal">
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

        <div class="modal-body">
          <div class="screener-toolbar">
            <div class="source-switch" role="group" aria-label="扫描范围">
              <button
                type="button"
                class="source-btn"
                :class="{ active: source === 'db' }"
                :aria-pressed="source === 'db'"
                @click="source = 'db'"
              >
                全市场
              </button>
              <button
                type="button"
                class="source-btn"
                :class="{ active: source === 'watchlist' }"
                :aria-pressed="source === 'watchlist'"
                @click="source = 'watchlist'"
              >
                自选池
              </button>
            </div>
            <button
              type="button"
              class="dump-btn"
              :disabled="dumpSyncing || scanning"
              title="同花顺全市场 10 年日K（下载约 180MB），前复权后写入本地库（约增大 1GB），耗时数分钟"
              @click="syncMarketDump"
            >
              {{ dumpLabel }}
            </button>
            <button type="button" class="scan-btn" :disabled="scanning || dumpSyncing" @click="runScan">
              {{ scanLabel }}
            </button>
            <span v-if="scannedAt" class="scan-time">{{ fmtTime(scannedAt) }} 扫描</span>
            <span v-if="dumpText" class="scan-time">{{ dumpText }}</span>
            <div v-if="scanning" class="progress-track" role="progressbar" :aria-valuenow="progressPct">
              <div class="progress-bar" :style="{ width: progressPct + '%' }" />
            </div>
            <div v-else-if="dumpSyncing" class="progress-track" role="progressbar" :aria-valuenow="dumpPct">
              <div class="progress-bar" :style="{ width: dumpPct + '%' }" />
            </div>
          </div>

          <div v-if="error" class="error-banner">
            <span class="error-icon">!</span>
            <span class="error-text">{{ error }}</span>
          </div>

          <div v-if="hasResults || summary.total > 0" class="screener-meta">
            <div class="meta-line">
              <span>已扫描 <b>{{ summary.total }}</b></span>
              <span>可判定 <b>{{ summary.ready }}</b></span>
              <span>好転 <b class="rust">{{ summary.bullish }}</b></span>
              <span v-if="summary.fresh">刚转 <b>{{ summary.fresh }}</b></span>
              <span>质量通过 <b>{{ qualityCount }}</b></span>
              <span v-if="summary.stExcluded">剔除 ST <b class="warn">{{ summary.stExcluded }}</b></span>
              <span v-if="summary.skipped">跳过 <b>{{ summary.skipped }}</b></span>
              <span v-if="summary.failed">失败 <b class="danger">{{ summary.failed }}</b></span>
            </div>
            <div v-if="summary.stUnknown" class="meta-sub warn">
              {{ summary.stUnknown }} 只候选未取到名称，ST 未能校验；名单里可能混有 ST
            </div>
            <div v-if="summary.latestDate" class="meta-sub">
              数据截至 {{ summary.latestDate }}
              <template v-if="summary.oldestDate && summary.oldestDate !== summary.latestDate">
                （最早 {{ summary.oldestDate }}，逐只看「截至」列）
              </template>
              · {{ mode === "db" ? "日 K 库内末根，不实时补拉" : "本地不足 78 根时已联网补拉" }}
              · ST 按名称剔除
            </div>
            <div class="meta-sub">
              参数 9/26/52，三役 = 转换线&gt;基准线 + 迟行&gt;26 根前收盘 + 价格在云上；
              完整成云需 ≥{{ ICHIMOKU_MIN_BARS }} 根。形态描述，不是买卖建议。
            </div>
            <details class="meta-details">
              <summary>质量筛选口径与漏斗</summary>
              <ul>
                <li>可交易：日K ≥120 根、现价 ≥2 元、20 日均成交额 ≥1 亿元</li>
                <li>不追高：现价距云上沿 ≤10%（在云下不因这条被否）</li>
                <li>云质量：云厚 ≥1.5%；趋势：MA5&gt;MA10&gt;MA20 且 MA20 上行，MACD DIF&gt;DEA 且 &gt;0</li>
                <li>量能：5 日均量 ≥20 日均量 ×1.1；相对强度：20 日跑赢上证（指数缺失时中性放行）</li>
                <li v-for="f in qualityFunnel" :key="f.key">{{ f.label }} {{ f.n }}</li>
                <li>质量筛选只降低追高与弱势反弹风险，未做本地库回测，不是买卖建议</li>
              </ul>
            </details>
            <details v-if="skipped.length || failed.length" class="meta-details">
              <summary>跳过 / 失败明细</summary>
              <ul>
                <li v-for="s in skipped" :key="'s-' + s.code">
                  {{ s.code }} — {{ s.reason }}
                </li>
                <li v-for="f in failed" :key="'f-' + f.code" class="danger">
                  {{ f.code }} — {{ f.reason }}
                </li>
              </ul>
            </details>
          </div>

          <div class="filter-row" v-if="hasResults">
            <button
              type="button"
              class="filter-chip select-all"
              :disabled="!visible.length"
              @click="toggleSelectVisible"
            >
              {{ allVisibleSelected ? "取消全选" : "全选本页" }}
            </button>
            <span class="filter-sep" aria-hidden="true"></span>
            <button
              v-for="f in filters"
              :key="f.id"
              type="button"
              class="filter-chip"
              :class="{ active: filter === f.id }"
              :aria-pressed="filter === f.id"
              @click="filter = f.id"
            >
              {{ f.label }} <span class="chip-count">{{ f.n }}</span>
            </button>
            <span class="filter-sep" aria-hidden="true"></span>
            <button
              type="button"
              class="filter-chip"
              :class="{ active: qualityOnly }"
              :aria-pressed="qualityOnly"
              @click="qualityOnly = !qualityOnly"
            >
              质量通过 <span class="chip-count">{{ qualityCount }}</span>
            </button>
            <span v-if="filtered.length > visible.length" class="display-note">
              显示前 {{ visible.length }} / 共 {{ filtered.length }}
            </span>
          </div>

          <div v-if="selected.length || batchHint" class="batch-bar">
            <span v-if="selected.length" class="batch-count">已选 {{ selected.length }} 只</span>
            <button
              type="button"
              class="batch-btn"
              :disabled="!selected.length"
              @click="addSelectedToWatchlist"
            >
              加入自选
            </button>
            <button
              type="button"
              class="batch-btn"
              :disabled="!selected.length"
              @click="addSelectedToPaper"
            >
              加入模拟盘
            </button>
            <button
              v-if="selected.length"
              type="button"
              class="batch-btn batch-btn--ghost"
              @click="clearSelection"
            >
              清空
            </button>
            <span v-if="batchHint" class="batch-hint">{{ batchHint }}</span>
          </div>

          <div class="table-scroll">
            <div v-if="scanning && !hasResults" class="state-block">
              <div class="state-icon">◷</div>
              <div class="state-text">{{ progress.phase || "扫描中" }}</div>
              <div class="state-sub">{{ progress.done }} / {{ progress.total }}</div>
            </div>

            <div v-else-if="dbEmpty" class="state-block">
              <div class="state-icon">☁</div>
              <div class="state-text">库内还没有完整成云的日 K</div>
              <div class="state-sub">
                完整成云需 ≥{{ ICHIMOKU_MIN_BARS }} 根；把自选打开一遍会自动落库，
                或切到「自选池」联网扫描。
              </div>
            </div>

            <div v-else-if="nothingReady" class="state-block">
              <div class="state-icon">—</div>
              <div class="state-text">没有可判定的标的</div>
              <div class="state-sub">
                {{ summary.total }} 只均未通过：日 K 不足 {{ ICHIMOKU_MIN_BARS }} 根或取数失败，
                明细见上方「跳过 / 失败明细」。
              </div>
            </div>

            <div v-else-if="watchlistEmpty" class="state-block">
              <div class="state-icon">☁</div>
              <div class="state-text">自选池为空</div>
              <div class="state-sub">先在自选股里添加标的，或切回「本地库」。</div>
            </div>

            <div v-else-if="!filtered.length" class="state-block">
              <div class="state-icon">—</div>
              <div class="state-text">当前筛选下没有标的</div>
              <div class="state-sub">试试「2/3 间近」或「全部」。</div>
            </div>

            <table v-else class="screener-table">
              <thead>
                <tr>
                  <th class="col-check" aria-label="选择"></th>
                  <th class="col-stock">股票</th>
                  <th class="col-num">现价 / 涨跌</th>
                  <th class="col-role">三役</th>
                  <th class="col-miss">缺项</th>
                  <th class="col-quality">质量</th>
                  <th class="col-turn">好転起点</th>
                  <th class="col-cloud">云</th>
                  <th class="col-bias">倾向</th>
                  <th class="col-date">截至</th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="row in visible"
                  :key="row.code"
                  class="stock-row"
                  role="button"
                  tabindex="0"
                  @click="openStock(row)"
                  @keydown.enter.prevent="openStock(row)"
                  @keydown.space.prevent="openStock(row)"
                >
                  <td class="col-check">
                    <input
                      type="checkbox"
                      class="row-check"
                      :checked="selectedSet.has(row.code)"
                      :aria-label="`选择 ${row.name || row.code}`"
                      @click.stop
                      @keydown.stop
                      @change="toggleRow(row.code)"
                    />
                  </td>
                  <td class="col-stock">
                    <span class="stock-name">{{ row.name || row.code }}</span>
                    <span class="stock-code">{{ row.code }}</span>
                  </td>
                  <td class="col-num">
                    <span class="price">{{ fmtNum(row.price) }}</span>
                    <span class="chg" :class="trendClass(row.changePct)">{{ fmtPctOrDash(row.changePct) }}</span>
                  </td>
                  <td class="col-role">
                    <span class="role-badge" :class="roleClass(row)">{{ row.count }}/3</span>
                  </td>
                  <td class="col-miss">{{ missingText(row) }}</td>
                  <td
                    class="col-quality"
                    :class="{ 'is-fail': row.quality && !row.quality.pass }"
                    :title="qualityTitle(row)"
                  >
                    {{ qualityText(row) }}
                  </td>
                  <td class="col-turn" :class="{ fresh: row.fresh }" :title="row.sinceDate ? `好転起点 ${row.sinceDate}` : ''">
                    {{ turnText(row) }}
                  </td>
                  <td class="col-cloud">{{ cloudText(row) }}</td>
                  <td class="col-bias" :class="biasClass(row)">{{ row.bias }}</td>
                  <td class="col-date">{{ row.lastDate || "—" }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style>
@import "../assets/modal.css";
</style>

<style scoped>
.modal-container {
  width: 880px;
  max-width: 95vw;
  max-height: 86vh;
}

.modal-header {
  padding: 16px 22px;
  border-bottom-color: var(--border-light);
}

.screener-badge {
  font-size: 11px;
  padding: 3px 9px;
  border-radius: var(--radius-full);
  background: var(--apricot-wash);
  color: var(--rust);
  font-weight: 600;
}

/* ── 工具栏 ── */
.screener-toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 22px;
  border-bottom: 1px solid var(--border-light);
  flex-shrink: 0;
}

.source-switch {
  display: flex;
  gap: 1px;
  padding: 2px;
  background: var(--fog);
  border-radius: var(--radius-full);
}

.source-btn {
  border: none;
  background: transparent;
  padding: 5px 12px;
  border-radius: var(--radius-full);
  font-size: 12px;
  color: var(--text-secondary);
  cursor: pointer;
  transition: background var(--transition-fast), color var(--transition-fast);
}
.source-btn:hover {
  color: var(--text-primary);
}
.source-btn.active {
  background: var(--card-bg);
  color: var(--text-primary);
  box-shadow: var(--shadow-control);
}

.dump-btn {
  border: 1px solid var(--border-light);
  background: transparent;
  color: var(--text-secondary);
  padding: 5px 12px;
  border-radius: var(--radius-full);
  font-size: 12px;
  cursor: pointer;
  transition: border-color var(--transition-fast), color var(--transition-fast);
}
.dump-btn:hover:not(:disabled) {
  color: var(--text-primary);
  border-color: var(--text-muted);
}
.dump-btn:disabled {
  opacity: 0.6;
  cursor: default;
}

.scan-btn {
  border: none;
  background: var(--apricot-wash);
  color: var(--rust);
  padding: 6px 16px;
  border-radius: var(--radius-full);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  transition: background var(--transition-fast), transform var(--transition-fast);
}
.scan-btn:hover:not(:disabled) {
  background: var(--apricot);
}
.scan-btn:active:not(:disabled) {
  transform: scale(0.97);
}
.scan-btn:disabled {
  opacity: 0.6;
  cursor: default;
}

.scan-time {
  font-size: 11px;
  color: var(--text-muted);
}

.progress-track {
  flex: 1;
  height: 4px;
  min-width: 60px;
  background: var(--fog);
  border-radius: var(--radius-full);
  overflow: hidden;
}
.progress-bar {
  height: 100%;
  background: var(--rust);
  border-radius: var(--radius-full);
  transition: width var(--transition-base);
}

/* ── 汇总与口径 ── */
.screener-meta {
  padding: 10px 22px 8px;
  flex-shrink: 0;
}
.meta-line {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 14px;
  font-size: 12px;
  color: var(--text-secondary);
}
.meta-line b {
  font-weight: 600;
  color: var(--text-primary);
}
.meta-line b.rust {
  color: var(--rust);
}
.meta-line b.danger {
  color: var(--danger-ink);
}
.meta-line b.warn,
.meta-sub.warn {
  color: var(--warn-ink);
}
.meta-sub {
  margin-top: 4px;
  font-size: 11px;
  line-height: 1.5;
  color: var(--text-muted);
}
.meta-details {
  margin-top: 4px;
  font-size: 11px;
  color: var(--text-muted);
}
.meta-details summary {
  cursor: pointer;
  color: var(--text-secondary);
}
.meta-details ul {
  margin: 6px 0 0;
  padding-left: 16px;
  max-height: 120px;
  overflow-y: auto;
  line-height: 1.6;
}
.meta-details .danger {
  color: var(--danger-ink);
}

/* ── 筛选 ── */
.filter-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 0 22px 10px;
  flex-shrink: 0;
}
.filter-chip {
  border: 1px solid var(--border);
  background: transparent;
  color: var(--text-secondary);
  padding: 4px 10px;
  border-radius: var(--radius-full);
  font-size: 11.5px;
  cursor: pointer;
  transition: background var(--transition-fast), border-color var(--transition-fast),
    color var(--transition-fast);
}
.filter-chip:hover {
  background: var(--hover-bg);
  border-color: var(--border-light);
}
.filter-chip.active {
  background: var(--card-bg);
  border-color: var(--rust);
  color: var(--rust);
}
.chip-count {
  opacity: 0.65;
  font-variant-numeric: tabular-nums;
}

.select-all {
  border-style: dashed;
}
.select-all:disabled {
  opacity: 0.5;
  cursor: default;
}

.filter-sep {
  align-self: center;
  width: 1px;
  height: 16px;
  background: var(--border);
  flex-shrink: 0;
}

/* ── 批量加入自选 / 模拟盘 ── */
.batch-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 22px;
  border-top: 1px solid var(--border-light);
  border-bottom: 1px solid var(--border-light);
  background: var(--fog);
  flex-shrink: 0;
}
.batch-count {
  font-size: 11.5px;
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
}
.batch-btn {
  border: 1px solid var(--border);
  background: var(--card-bg);
  color: var(--text-secondary);
  padding: 4px 10px;
  border-radius: var(--radius-full);
  font-size: 11.5px;
  cursor: pointer;
  transition: background var(--transition-fast), border-color var(--transition-fast),
    color var(--transition-fast);
}
.batch-btn:hover:not(:disabled) {
  border-color: var(--rust);
  color: var(--rust);
}
.batch-btn:active:not(:disabled) {
  transform: scale(0.97);
}
.batch-btn:disabled {
  opacity: 0.45;
  cursor: default;
}
.batch-btn--ghost {
  border-color: transparent;
  background: transparent;
}
.batch-hint {
  margin-left: auto;
  font-size: 11px;
  color: var(--text-muted);
}

.display-note {
  align-self: center;
  margin-left: auto;
  font-size: 11px;
  color: var(--text-muted);
}

/* ── 表格（滚动容器不得留 padding-top，sticky 表头才能贴住） ── */
.table-scroll {
  flex: 1;
  overflow: auto;
  min-height: 0;
  border-top: 1px solid var(--border-light);
}

.screener-table {
  width: 100%;
  border-collapse: separate;
  border-spacing: 0;
  font-size: 12px;
}

.screener-table thead th {
  position: sticky;
  top: 0;
  z-index: 1;
  background: var(--card-bg);
  border-bottom: 1px solid var(--border);
  padding: 8px 10px;
  text-align: left;
  font-weight: 500;
  font-size: 11px;
  color: var(--text-muted);
  white-space: nowrap;
}

.screener-table td {
  padding: 8px 10px;
  border-bottom: 1px solid var(--border-light);
  vertical-align: top;
}

.stock-row {
  cursor: pointer;
  transition: background var(--transition-fast);
}
.stock-row:hover {
  background: var(--hover-bg);
}
.stock-row:active {
  background: var(--active-bg);
}
.stock-row:focus-visible {
  outline-offset: -2px;
}

.screener-table .col-check {
  width: 30px;
  padding-right: 0;
}
.row-check {
  display: block;
  width: 13px;
  height: 13px;
  accent-color: var(--rust);
  cursor: pointer;
}

.col-stock {
  min-width: 116px;
}
.stock-name {
  display: block;
  color: var(--text-primary);
  font-weight: 500;
}
.stock-code {
  display: block;
  margin-top: 1px;
  color: var(--text-muted);
  font-size: 11px;
}

.col-num {
  text-align: right;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.col-num .price {
  display: block;
  color: var(--text-primary);
}
.col-num .chg {
  display: block;
  font-size: 11px;
}

.col-role {
  white-space: nowrap;
}
.role-badge {
  display: inline-block;
  padding: 1px 7px;
  border-radius: var(--radius-full);
  font-size: 11px;
  font-weight: 600;
}
.role-badge.is-bull {
  background: var(--apricot-wash);
  color: var(--rust);
}
.role-badge.is-near {
  background: var(--warn-bg);
  color: var(--warn-ink);
}
.role-badge.is-muted {
  background: var(--fog);
  color: var(--text-muted);
}

.col-miss {
  color: var(--text-muted);
  font-size: 11px;
  line-height: 1.45;
  min-width: 150px;
}

.col-quality {
  color: var(--text-muted);
  font-size: 11px;
  line-height: 1.45;
  min-width: 150px;
}
.col-quality.is-fail {
  color: var(--warn-ink);
}

.col-turn {
  white-space: nowrap;
  color: var(--text-secondary);
  font-size: 11px;
}
.col-turn.fresh {
  color: var(--rust);
  font-weight: 600;
}

.col-cloud {
  white-space: nowrap;
  color: var(--text-secondary);
  font-size: 11px;
}

.col-bias {
  white-space: nowrap;
  font-size: 11.5px;
  font-weight: 500;
}
.col-bias.up {
  color: var(--rust);
}
.col-bias.down {
  color: var(--text-secondary);
}
.col-bias.is-muted {
  color: var(--text-muted);
}

.col-date {
  white-space: nowrap;
  color: var(--text-muted);
  font-size: 11px;
}
</style>