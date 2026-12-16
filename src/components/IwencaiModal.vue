<script setup>
/**
 * 问财选股弹窗
 *
 * 由主窗口顶部"选股"按钮打开。内部复用 useIwencaiRobot 全链路：
 * WebView 内注入 chameleon.js 生成 Cookie v → 调用 Rust get_iwencai_robot（首屏）
 * / get_iwencai_page（服务端翻页）→ 渲染结果表格。
 * 点击结果行 → emit 选股事件联动主窗口选中并聚焦，随后关闭弹窗。
 */
import { ref, computed, reactive, watch, nextTick } from "vue";
import { invoke } from "@tauri-apps/api/core";
import {
  useIwencaiRobot,
  normalizeIwencaiResult,
  parseIwencaiCode,
} from "../composables/useIwencaiRobot";
import { ichimoku, threeRolesSeries } from "../utils/ichimoku.js";
import { useSettings } from "../composables/useSettings.js";

const props = defineProps({
  show: { type: Boolean, default: false },
});
const emit = defineEmits(["close", "select-stock", "add-watchlist", "ai-analyze"]);

const { data, loading, error, vError, search, goPage, warmV } = useIwencaiRobot();
const { state: settings } = useSettings();

const question = ref("");
const page = ref(1);
// 服务端分页：首屏 get-robot-data 上限 100 行，翻页走 render 网关按 page/perpage 取后续页
const perpage = 100;
const inputRef = ref(null);
// "AI 分析这批股票"已发送标记（短暂显示 ✓ 后复位）
const aiSent = ref(false);
// "AI 优化"状态与提示
const aiOptimizing = ref(false);
const aiHint = ref("");
const aiHintOk = ref(false);

/** localStorage 安全读取（隐私模式/quota 异常时返回 null） */
function safeGet(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** localStorage 安全写入（quota 满等异常静默忽略） */
function safeSet(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch { /* ignore quota errors */ }
}

// ── 查询历史（快捷选股）：每次查询自动记录，可单条删除/清空 ──
const HISTORY_KEY = "stock-analysis-iwencai-history";
const HISTORY_MAX = 20; // 最多保留 20 条，超出丢弃最旧

/** 加载查询历史（数组，最新在前） */
function loadHistory() {
  try {
    const raw = safeGet(HISTORY_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr.slice(0, HISTORY_MAX) : [];
  } catch {
    return [];
  }
}

const searchHistory = ref(loadHistory());

/** 记录一次查询：去重（重复的移到最前）+ 上限裁剪 + 持久化 */
function recordSearch(q) {
  const text = String(q || "").trim();
  if (!text) return;
  const rest = searchHistory.value.filter((h) => h !== text);
  searchHistory.value = [text, ...rest].slice(0, HISTORY_MAX);
  safeSet(HISTORY_KEY, JSON.stringify(searchHistory.value));
}

/** 删除单条历史 */
function removeHistoryItem(q) {
  searchHistory.value = searchHistory.value.filter((h) => h !== q);
  safeSet(HISTORY_KEY, JSON.stringify(searchHistory.value));
}

/** 清空全部历史 */
function clearSearchHistory() {
  searchHistory.value = [];
  safeSet(HISTORY_KEY, JSON.stringify([]));
}

/** 点击历史条目：填入输入框并立即查询 */
function useHistory(q) {
  question.value = q;
  doSearch();
}

// 预置示例问句（点击快速填充输入框；查询历史见上方 searchHistory）
const examples = [
  "非ST ，现价与一年内最低价比从小到大排列，(9:25分至9:40分成交量÷自由流通股×100)>2，实际换手率大于1，现价>开盘价，现价>均价,量比>1,5日均价/20日均价>1,5天日均成交量/20天日均成交量>1,3天内无涨停，集中度变小，二季报盈利或二季报预告盈利或年报盈利，现价与一年内最低价比从小到大排列，市值大于30亿",
];

const normalized = computed(() => normalizeIwencaiResult(data.value));
const rowCount = computed(() => data.value?.rowCount ?? 0);
// 服务端翻页：每页直接展示当前页返回的行
const localRows = computed(() => normalized.value.rows);
const totalPages = computed(() => {
  const n = rowCount.value;
  return Math.max(1, Math.ceil(n / perpage));
});

// ── 一目均衡表三役好転（本地历史库日K，与一目选股同口径）──
const ICHIMOKU_MIN_BARS = 78;
const DB_KLINE_LIMIT = 140;
const ichStatus = reactive({});
let ichSeq = 0;

/** 把一只票的日K收敛成表格单元格状态 */
function ichStateOf(bars) {
  if (!Array.isArray(bars) || bars.length < ICHIMOKU_MIN_BARS) {
    return {
      state: "nodata",
      label: "—",
      title: `本地日K ${bars?.length || 0} 根，不足 ${ICHIMOKU_MIN_BARS} 根（可在「一目」同步全市场日K）`,
    };
  }
  const res = ichimoku(bars);
  if (!res.ready) {
    return { state: "nodata", label: "—", title: "云未成形，无法判定三役" };
  }
  const roles = threeRolesSeries(res, 5);
  const latest = roles.latest;
  if (!latest) {
    return { state: "nodata", label: "—", title: "迟行线缺 26 根前收盘参照" };
  }
  const lastDate = bars[bars.length - 1]?.date || "";
  const missing = [];
  if (!latest.tenkanAbove) missing.push("转换线≤基准线");
  if (!latest.chikouAbove) missing.push("迟行≤26根前收盘");
  if (!latest.above) missing.push("价格不在云上");
  const detail = latest.bullish
    ? `三役好転${roles.isFresh ? "（刚转）" : ""}`
    : `${latest.count}/3（差：${missing.join("、")}）`;
  return {
    state: latest.bullish ? "bullish" : latest.count >= 1 ? "near" : "other",
    label: latest.bullish ? "三役好転" : latest.count >= 1 ? `${latest.count}/3` : "—",
    title: `${detail} · 数据截至 ${lastDate}`,
  };
}

/** 当前页所有代码读取本地日K并计算三役（代际守卫，旧页结果丢弃） */
async function loadIchimokuRows(rows) {
  const seq = ++ichSeq;
  for (const key of Object.keys(ichStatus)) delete ichStatus[key];
  const codes = [];
  for (const row of rows) {
    const parsed = parseIwencaiCode(row);
    if (!parsed || ichStatus[parsed.code]) continue;
    ichStatus[parsed.code] = { state: "loading", label: "…", title: "读取本地日K…" };
    codes.push(parsed.code);
  }
  if (!codes.length) return;
  let cursor = 0;
  const workers = Array.from({ length: Math.min(8, codes.length) }, async () => {
    while (cursor < codes.length) {
      const code = codes[cursor++];
      try {
        const bars = await invoke("get_kline_history", {
          code,
          period: "day",
          limit: DB_KLINE_LIMIT,
        });
        if (seq !== ichSeq) return;
        ichStatus[code] = ichStateOf(bars);
      } catch (e) {
        if (seq !== ichSeq) return;
        ichStatus[code] = { state: "nodata", label: "—", title: `读取本地日K失败：${e}` };
      }
    }
  });
  await Promise.all(workers);
}

watch(
  () => data.value,
  (d) => {
    loadIchimokuRows(d?.datas || []);
  }
);

function ichOf(row) {
  const parsed = parseIwencaiCode(row);
  return parsed ? ichStatus[parsed.code] : null;
}
function ichClass(row) {
  const s = ichOf(row);
  return s ? `ich-${s.state}` : "ich-loading";
}
function ichLabel(row) {
  return ichOf(row)?.label ?? "…";
}
function ichTitle(row) {
  return ichOf(row)?.title || "读取本地日K…";
}

watch(
  () => props.show,
  (show) => {
    if (!show) return;
    nextTick(() => inputRef.value?.focus());
    // 打开弹窗立即预热问财凭证 v（chameleon.js 持续刷新，有效约 30 分钟）：
    // 避免首次搜索时才注入导致的等待，也防止弹窗闲置后凭证过期
    warmV().catch(() => {
      /* 预热失败不阻塞 UI，搜索时会自动重试 */
    });
  }
);

/** 回车查询：IME 组词中（如拼音候选未上屏）不触发，避免吞掉候选词 */
function onEnterSearch(e) {
  if (e.isComposing || e.keyCode === 229) return;
  e.preventDefault();
  doSearch();
}

/** 执行搜索（第 1 页）；同时把本次查询记入历史（快捷选股区） */
function doSearch() {
  const q = question.value.trim();
  if (!q) return;
  page.value = 1;
  aiSent.value = false;
  recordSearch(q);
  search(q, 1, perpage);
}

/**
 * 清洗 AI 返回的优化查询：剥 markdown 围栏/常见前缀，换行压成 "; "
 */
function cleanOptimizedQuery(text) {
  let t = String(text || "").trim();
  // 剥 markdown 代码块围栏
  t = t.replace(/^```[a-z]*\s*/i, "").replace(/```\s*$/i, "");
  // 优先按 JSON 解析（{ "query": "..." }）
  const jsonMatch = t.match(/\{[\s\S]*"query"[\s\S]*\}/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]);
      if (parsed.query && String(parsed.query).trim()) {
        t = String(parsed.query).trim();
      }
    } catch { /* 解析失败走文本清洗 */ }
  }
  // 剥常见前缀标签
  t = t.replace(/^(优化后(的)?(问财)?(查询|语句)?[:：]?|查询语句[:：]?|问财[:：]?|建议(查询|语句)[:：]?)\s*/i, "");
  // 换行 → 分号分隔（问财条件语法），连续空白压成单空格
  t = t.replace(/\s*\n\s*/g, "; ").replace(/[;；]\s*$/g, "").trim();
  return t;
}

/** "✨ AI 优化"：理解输入框内容的目的，改写/补全为更专业的问财查询 */
async function optimizeQuery() {
  const raw = question.value.trim();
  if (!raw || aiOptimizing.value) return;

  const apiKey = safeGet("stock-analysis-ai-api-key");
  if (!apiKey) {
    aiHintOk.value = false;
    aiHint.value = "请先在设置中配置 AI API Key";
    return;
  }

  aiOptimizing.value = true;
  aiHint.value = "";
  aiHintOk.value = false;
  try {
    const model = settings.aiModel || "deepseek-flash";
    const prompt =
      `你是问财选股查询优化助手。用户输入了选股条件，请理解他的意图，` +
      `把条件改写为更专业、更完整的问财查询语句。\n\n` +
      `规则：\n` +
      `1. 只输出 JSON：{"query": "优化后的查询语句"}，不要输出任何其他内容、解释或 Markdown。\n` +
      `2. 条件之间用分号「;」分隔；用「大于/小于/不低于/不高于/等于」等明确表述。\n` +
      `3. 市值/成交额等带单位（亿/万），如「总市值大于100亿」。\n` +
      `4. 保留用户明确指定的条件；可补充常见维度（如换手率、量比、涨幅、市值区间、市盈率等），` +
      `但不要偏离用户意图，不要添加用户明确排除的内容。\n\n` +
      `用户输入：\n${raw}`;

    const result = await invoke("call_llm", {
      apiKey,
      model,
      messages: [{ role: "user", content: prompt }],
      tools: [],
      reasoningEffort: "low",
      thinkingEnabled: false,
      // 问财改写只需一句 JSON，256 tokens 足够（后端缺省 393216 太浪费）
      maxTokens: 256,
    });

    const optimized = cleanOptimizedQuery(result?.choices?.[0]?.message?.content || "");
    if (!optimized) {
      aiHint.value = "AI 未能生成有效查询，请手动调整或重试";
      return;
    }

    question.value = optimized;
    aiHintOk.value = true;
    aiHint.value = "已优化查询并开始搜索";
    doSearch();
  } catch (e) {
    aiHintOk.value = false;
    aiHint.value = `AI 优化失败: ${e?.message || e}`;
  } finally {
    aiOptimizing.value = false;
  }
}

/** "AI 分析这批股票"：把当前查询 + 完整结果表发给主窗口全局 AI 解读（整个列表不截断） */
function onAiAnalyze() {
  if (!data.value || !normalized.value.rows.length) return;
  emit("ai-analyze", {
    question: question.value.trim(),
    total: data.value.rowCount ?? normalized.value.rows.length,
    columns: normalized.value.columns.map((c) => ({
      key: c.key ?? c.label ?? c.name,
      name: c.name || c.key,
    })),
    rows: normalized.value.rows,
  });
  aiSent.value = true;
  setTimeout(() => { aiSent.value = false; }, 3000);
}

/** 翻页：请求服务端对应页，成功后才更新页码 */
async function changePage(p) {
  if (p < 1 || p > totalPages.value || p === page.value || loading.value) return;
  const ok = await goPage(p, perpage);
  if (ok) page.value = p;
}

/** 点击行 → 通知主窗口选中股票并关闭弹窗 */
function onRowClick(row) {
  const parsed = parseIwencaiCode(row);
  if (!parsed) return;
  const name = String(row["股票简称"] ?? "");
  emit("select-stock", { code: parsed.code, market: parsed.market, name });
  emit("close");
}

/** 本窗口会话内已加入自选的代码集合（防止重复加） */
const starred = reactive(new Set());

/** 行内股票代码（用于按钮状态判断） */
function rowCode(row) {
  const parsed = parseIwencaiCode(row);
  return parsed ? parsed.code : "";
}

/** 点击「自选」→ 通知主窗口加入自选并本地标记 */
function onAddWatchlist(row) {
  const parsed = parseIwencaiCode(row);
  if (!parsed || starred.has(parsed.code)) return;
  const name = String(row["股票简称"] ?? "");
  emit("add-watchlist", { code: parsed.code, market: parsed.market, name });
  starred.add(parsed.code);
}

/** 单元格显示：空值 → --；数值列按列类型/单位格式化（长小数、大数读起来更直观） */
function cellText(v, col) {
  if (v === null || v === undefined || v === "") return "--";
  if (col?.type === "DOUBLE" || typeof v === "number") {
    const num = Number(v);
    if (Number.isFinite(num)) {
      const abs = Math.abs(num);
      if (abs >= 1e8) return (num / 1e8).toFixed(2) + "亿";
      if (abs >= 1e4) return (num / 1e4).toFixed(2) + "万";
      return Number.isInteger(num) ? String(num) : num.toFixed(2);
    }
  }
  return String(v);
}

/** 数值列右对齐（只认服务端给的 DOUBLE 类型；缺 type 时不靠列名猜，宁可左对齐也不误导） */
function isNumCol(col) {
  return col?.type === "DOUBLE";
}
</script>

<template>
  <Teleport to="body">
    <div v-if="show" class="modal-overlay" @click.self="emit('close')">
      <div class="modal-container iwencai-modal">
        <div class="modal-header">
          <div class="modal-header-left">
            <svg
              width="18"
              height="18"
              viewBox="0 0 16 16"
              fill="none"
              stroke="var(--ink)"
              stroke-width="1.4"
              aria-hidden="true"
            >
              <circle cx="6.5" cy="6.5" r="4" />
              <path d="M9.5 9.5L14 14" stroke-linecap="round" />
              <path d="M4.5 6.5h4M6.5 4.5v4" stroke-linecap="round" />
            </svg>
            <span class="modal-title">智能选股</span>
            <span class="toolbar-badge">问财</span>
          </div>
          <div class="modal-header-actions">
            <button
              class="ai-optimize-btn"
              :disabled="!question.trim() || aiOptimizing"
              :title="question.trim() ? 'AI 根据你的输入意图优化选股条件' : '输入选股条件后才能优化'"
              @click="optimizeQuery"
            >
              <span v-if="aiOptimizing" class="ai-opt-spinner"></span>
              <svg v-else width="13" height="13" viewBox="0 0 24 24" fill="none">
                <path d="M12 2L14.09 8.26L20 9.27L15.5 13.97L16.82 20L12 16.77L7.18 20L8.5 13.97L4 9.27L9.91 8.26L12 2Z" fill="currentColor" stroke="currentColor" stroke-width="0.5"/>
              </svg>
              {{ aiOptimizing ? "优化中…" : "AI 优化" }}
            </button>
            <button
              class="search-btn"
              :disabled="loading || !question.trim()"
              @click="doSearch"
            >
              <span v-if="loading" class="spinner"></span>
              {{ loading ? "查询中…" : "查询" }}
            </button>
            <button class="modal-close" title="关闭" @click="emit('close')">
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
        </div>

        <div class="modal-body iwencai-body">
      <!-- 问句输入区 -->
      <section class="query-card">
        <textarea
          ref="inputRef"
          v-model="question"
          class="query-input"
          rows="4"
          placeholder="输入选股条件，如：非ST，市值大于50亿，量比大于1…"
          @keydown.enter.exact="onEnterSearch"
        ></textarea>
        <div class="query-actions">
          <!-- 预置示例（点击填充输入框） -->
          <div class="query-examples">
            <span class="example-label">试试：</span>
            <button
              v-for="ex in examples"
              :key="ex"
              class="example-chip"
              :title="ex"
              @click="question = ex"
            >{{ ex }}</button>
          </div>
          <!-- 最近查询（自动记录，可单条删除/清空；点击直接重新查询） -->
          <div v-if="searchHistory.length" class="query-examples history-row">
            <span class="example-label">最近查询：</span>
            <span v-for="h in searchHistory" :key="h" class="history-chip">
              <button class="history-chip-btn" :title="h" @click="useHistory(h)">{{ h }}</button>
              <button class="history-chip-del" title="删除该记录" @click="removeHistoryItem(h)">×</button>
            </span>
            <button class="history-clear" title="清空全部查询记录" @click="clearSearchHistory">清空</button>
          </div>
        </div>
        <!-- AI 优化提示 -->
        <div v-if="aiHint" class="ai-hint" :class="{ ok: aiHintOk }">{{ aiHint }}</div>
      </section>

      <!-- v 凭证错误提示 -->
      <div v-if="vError" class="error-banner">
        <span class="error-icon">!</span>
        <span class="error-text">无法获取问财验证凭证，请检查网络后重试</span>
      </div>

      <!-- 查询错误提示 -->
      <div v-else-if="error" class="error-banner">
        <span class="error-icon">!</span>
        <span class="error-text">{{ error }}</span>
      </div>

      <!-- 结果区 -->
      <section v-if="data" class="result-card" :class="{ 'is-loading': loading }">
        <div class="result-meta">
          <div class="result-info">
            <span class="result-count">共 <b>{{ rowCount }}</b> 条结果</span>
            <template v-if="totalPages > 1">
              <span class="meta-sep">·</span>
              <span class="result-page">第 {{ page }} / {{ totalPages }} 页</span>
            </template>
          </div>
          <div class="result-actions">
            <button
              class="meta-btn ai-analyze-btn"
              :class="{ sent: aiSent }"
              :disabled="!normalized.rows.length"
              title="把当前筛选结果发送给 AI 解读（打开全局 AI 分析）"
              @click="onAiAnalyze"
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" v-if="!aiSent">
                <path d="M12 2L14.09 8.26L20 9.27L15.5 13.97L16.82 20L12 16.77L7.18 20L8.5 13.97L4 9.27L9.91 8.26L12 2Z" fill="currentColor" stroke="currentColor" stroke-width="0.5"/>
              </svg>
              {{ aiSent ? "✓ 已发送 AI 分析" : "AI 分析这批股票" }}
            </button>
          </div>
        </div>
        <div class="result-table-wrap">
          <table class="result-table">
            <thead>
              <tr>
                <th class="ich-col" title="一目均衡表三役好転（本地历史库日K）">一目</th>
                <th
                  v-for="col in normalized.columns"
                  :key="col.key"
                  :class="{ 'col-num': isNumCol(col) }"
                >
                  {{ col.name || col.key }}
                </th>
                <th class="th-sticky">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="(row, i) in localRows"
                :key="i"
                class="result-row"
                @click="onRowClick(row)"
              >
                <td class="ich-cell" :class="ichClass(row)" :title="ichTitle(row)">
                  {{ ichLabel(row) }}
                </td>
                <td
                  v-for="col in normalized.columns"
                  :key="col.key"
                  :class="{ 'col-num': isNumCol(col) }"
                >
                  {{ cellText(row[col.key], col) }}
                </td>
                <td class="td-sticky">
                  <button
                    class="star-btn"
                    :class="{ added: starred.has(rowCode(row)) }"
                    @click.stop="onAddWatchlist(row)"
                  >{{ starred.has(rowCode(row)) ? "✓ 已加" : "★ 自选" }}</button>
                </td>
              </tr>
              <tr v-if="!localRows.length">
                <td :colspan="normalized.columns.length + 2" class="table-empty">
                  本次条件没有选出股票，试试放宽条件或换个问法
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <!-- 分页（只有一页时不显示，页码信息已在标题行） -->
        <div v-if="totalPages > 1" class="pagination">
          <button class="page-btn" :disabled="page <= 1 || loading" @click="changePage(page - 1)">‹ 上一页</button>
          <span class="page-info">{{ page }} / {{ totalPages }}</span>
          <button class="page-btn" :disabled="page >= totalPages || loading" @click="changePage(page + 1)">下一页 ›</button>
        </div>
      </section>

      <!-- 首次查询加载中 -->
      <div v-else-if="loading" class="state-block loading-card">
        <span class="spinner spinner--dark"></span>
        <span class="state-text">正在查询…</span>
      </div>

      <!-- 空状态 -->
      <div v-else-if="!error" class="state-block empty-card">
        <svg
          class="state-icon"
          width="28"
          height="28"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.5"
          aria-hidden="true"
        >
          <circle cx="10.5" cy="10.5" r="6.5" />
          <path d="M15.5 15.5L21 21" stroke-linecap="round" />
        </svg>
        <p class="state-text">输入选股条件开始查询</p>
        <p class="state-sub">点击结果行查看个股详情</p>
      </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
@import "../assets/modal.css";

/* 浅色 Steep 设计系统（与主窗口一致） */
.iwencai-modal {
  width: 960px;
  max-width: 95vw;
  height: 86vh;
}

.toolbar-badge {
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.02em;
  color: var(--rust);
  background: var(--apricot-wash);
  padding: 3px 10px;
  border-radius: var(--radius-full);
}

.search-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 8px 24px;
  border: none;
  border-radius: var(--radius-full);
  background: var(--ink);
  color: var(--white);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  font-family: inherit;
  transition:
    background-color var(--transition-fast),
    opacity var(--transition-fast),
    transform var(--transition-fast);
}

.search-btn:hover:not(:disabled) {
  background: var(--ink-deep);
}

.search-btn:active:not(:disabled) {
  transform: scale(0.97);
}

.search-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

/* ===== AI 优化按钮 ===== */
.modal-header-actions {
  gap: 8px;
}

.ai-optimize-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 8px 20px;
  border-radius: var(--radius-full);
  border: 1px solid var(--rust);
  background: var(--apricot-wash);
  color: var(--rust);
  font-size: 13px;
  font-weight: 600;
  font-family: inherit;
  cursor: pointer;
  transition: all var(--transition-fast);
  white-space: nowrap;
}
.ai-optimize-btn:hover:not(:disabled) {
  background: var(--rust);
  color: var(--white);
}
.ai-optimize-btn:active:not(:disabled) {
  transform: scale(0.98);
}
.ai-optimize-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.ai-opt-spinner {
  width: 12px;
  height: 12px;
  border: 1.5px solid var(--rust);
  border-top-color: transparent;
  border-radius: 50%;
  animation: spin 0.7s linear infinite;
  flex-shrink: 0;
}
.ai-optimize-btn:hover:not(:disabled) .ai-opt-spinner {
  border-color: var(--white);
  border-top-color: transparent;
}

/* ===== AI 优化提示 ===== */
.ai-hint {
  margin-top: 10px;
  padding: 7px 12px;
  border-radius: var(--radius-xs);
  background: var(--danger-wash);
  border: 1px solid var(--danger-edge);
  color: var(--danger-ink);
  font-size: 12px;
  line-height: 1.5;
}
.ai-hint.ok {
  background: var(--success-wash);
  border-color: var(--success-edge);
  color: var(--green);
}

.spinner {
  width: 12px;
  height: 12px;
  border: 2px solid var(--white-edge);
  border-top-color: var(--white);
  border-radius: 50%;
  animation: spin 0.7s linear infinite;
}

.spinner--dark {
  width: 18px;
  height: 18px;
  border-color: var(--border);
  border-top-color: var(--rust);
}

/* ===== 主体 ===== */
.iwencai-body {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-height: 0;
  padding: 14px 16px 16px;
  background: var(--bg);
  overflow: hidden;
}

/* ===== 问句输入卡 ===== */
.query-card {
  padding: 14px 16px;
  background: var(--card-bg);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-card);
  flex-shrink: 0;
}

.query-input {
  width: 100%;
  box-sizing: border-box;
  resize: none;
  min-height: 96px;
  padding: 10px 14px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text-primary);
  font-size: 13px;
  line-height: 1.6;
  font-family: inherit;
  letter-spacing: -0.009em;
  transition:
    border-color var(--transition-fast),
    background-color var(--transition-fast),
    box-shadow var(--transition-fast);
}

.query-input:focus {
  border-color: var(--rust);
  background: var(--card-bg);
  box-shadow: var(--focus-glow);
}

.query-input::placeholder {
  color: var(--slate);
}

.query-actions {
  margin-top: 10px;
}

.query-examples {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.example-label {
  color: var(--text-muted);
  font-size: 12px;
}

.example-chip {
  max-width: 100%;
  padding: 4px 14px;
  border-radius: var(--radius-full);
  border: 1px solid var(--border);
  background: transparent;
  color: var(--text-secondary);
  font-size: 12px;
  font-family: inherit;
  cursor: pointer;
  /* 预置示例是一整句长条件，单行省略 + title 悬浮看全文，避免把输入卡撑成一堵墙 */
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  transition: all var(--transition-fast);
}

.example-chip:hover {
  border-color: var(--rust);
  color: var(--rust);
  background: var(--apricot-wash);
}

.example-chip:active {
  transform: scale(0.98);
  background: var(--apricot-wash);
}

/* ── 最近查询历史：单行横向滚动，避免 20 条历史把输入卡撑高 ── */
.history-row {
  margin-top: 8px;
  padding-top: 8px;
  padding-bottom: 2px;
  border-top: 1px dashed var(--border);
  flex-wrap: nowrap;
  overflow-x: auto;
}

.history-row .example-label {
  flex-shrink: 0;
}

.history-chip {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  max-width: 100%;
  flex-shrink: 0;
}

.history-chip-btn {
  max-width: 320px;
  padding: 4px 6px 4px 14px;
  border-radius: var(--radius-full) 0 0 var(--radius-full);
  border: 1px solid var(--border);
  border-right: none;
  background: transparent;
  color: var(--text-secondary);
  font-size: 12px;
  font-family: inherit;
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  transition: all var(--transition-fast);
}
.history-chip-btn:hover {
  border-color: var(--rust);
  color: var(--rust);
  background: var(--apricot-wash);
}
.history-chip-btn:active {
  transform: scale(0.98);
}

.history-chip-del {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 24px;
  padding: 0;
  border-radius: 0 var(--radius-full) var(--radius-full) 0;
  border: 1px solid var(--border);
  background: transparent;
  color: var(--text-muted);
  font-size: 13px;
  line-height: 1;
  cursor: pointer;
  transition: all var(--transition-fast);
}
.history-chip-del:hover {
  border-color: var(--danger-edge);
  color: var(--danger-ink);
  background: var(--danger-wash);
}

.history-clear {
  padding: 4px 12px;
  border-radius: var(--radius-full);
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-muted);
  font-size: 12px;
  font-family: inherit;
  cursor: pointer;
  transition: all var(--transition-fast);
}
.history-clear:hover {
  color: var(--danger-ink);
  background: var(--danger-wash);
}

/* ===== 错误横幅（复用 modal.css 视觉，去掉其弹窗内边距外边距） ===== */
.error-banner {
  margin: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 16px;
  background: var(--danger-wash);
  border: 1px solid var(--danger-edge);
  border-radius: var(--radius-md);
  flex-shrink: 0;
}

.error-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: var(--danger-ink);
  color: var(--white);
  font-size: 11px;
  font-weight: 700;
  flex-shrink: 0;
}

.error-text {
  font-size: 13px;
  color: var(--danger-ink);
  line-height: 1.4;
}

/* ===== 结果卡 ===== */
.result-card {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-height: 0;
  padding: 16px 16px 12px;
  background: var(--card-bg);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-card);
}

.result-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
  margin-bottom: 12px;
  flex-shrink: 0;
  font-size: 12px;
  color: var(--text-muted);
}

/* 左侧信息组：条数 / 页码 */
.result-info {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  min-width: 0;
}

.result-count b {
  color: var(--text-primary);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.meta-sep {
  color: var(--border);
}

.result-page {
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}

/* 翻页/查询进行中：保留旧表格但淡出并禁用交互 */
.result-card.is-loading .result-table-wrap,
.result-card.is-loading .pagination {
  opacity: 0.55;
  pointer-events: none;
  transition: opacity var(--transition-fast);
}

/* ===== 结果区批量操作 ===== */
.result-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

/* 操作按钮统一尺寸与形态，只靠颜色区分轻重 */
.meta-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 12px;
  border-radius: var(--radius-full);
  border: 1px solid var(--border);
  background: transparent;
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 500;
  font-family: inherit;
  white-space: nowrap;
  cursor: pointer;
  transition: all var(--transition-fast);
}
.meta-btn:hover:not(:disabled) {
  border-color: var(--rust);
  color: var(--rust);
  background: var(--apricot-wash);
}
.meta-btn:active:not(:disabled) {
  transform: scale(0.98);
}
.meta-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.meta-btn svg {
  flex-shrink: 0;
}

/* 主操作：AI 分析这批股票 */
.ai-analyze-btn {
  border-color: var(--rust);
  background: var(--apricot-wash);
  color: var(--rust);
  font-weight: 600;
}
.ai-analyze-btn:hover:not(:disabled) {
  background: var(--rust);
  color: var(--white);
}
.ai-analyze-btn.sent {
  border-color: var(--success-edge);
  background: var(--success-wash);
  color: var(--green);
}

.result-table-wrap {
  flex: 1;
  overflow: auto;
  min-height: 0;
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
}

.result-table {
  /* 内容不足时撑满容器，内容超宽时自然扩展（外层 wrap 横向滚动） */
  width: max-content;
  min-width: 100%;
  /* collapse 与 sticky 不兼容（滚动时边框错位），改用 separate */
  border-collapse: separate;
  border-spacing: 0;
  font-size: 12.5px;
}

.result-table th {
  position: sticky;
  top: 0;
  /* 高于 td-sticky(z1)：垂直滚动时表头不被数据行覆盖 */
  z-index: 2;
  background: var(--fog);
  color: var(--text-secondary);
  font-weight: 600;
  font-size: 12px;
  letter-spacing: 0.01em;
  text-align: left;
  padding: 9px 12px;
  border-bottom: 1px solid var(--border);
  white-space: nowrap;
}

.result-table td {
  padding: 8px 12px;
  border-bottom: 1px solid var(--border-light);
  white-space: nowrap;
  color: var(--text-primary);
  font-variant-numeric: tabular-nums;
}

/* 数值列右对齐：小数点位对齐后更容易上下比较（列类型由服务端 DOUBLE 判定） */
.result-table th.col-num,
.result-table td.col-num {
  text-align: right;
}

/* 一目三役列（置顶在结果最前） */
.result-table th.ich-col,
.result-table td.ich-cell {
  text-align: center;
  white-space: nowrap;
}

.result-table td.ich-cell {
  color: var(--text-muted);
}

.result-table td.ich-cell.ich-bullish {
  color: var(--rust);
  font-weight: 600;
}

.result-table td.ich-cell.ich-near {
  color: var(--text-secondary);
  font-weight: 500;
}

.result-table td.ich-cell.ich-loading {
  opacity: 0.6;
}

/* 首列数据（股票代码）横向滚动时吸附在左侧：列很多时滚到右边不会丢掉「这是哪只股」
   一目列在它前面，所以粘第 2 列；sticky 列背景必须不透明，否则底层内容会透出来 */
.result-table thead th:nth-child(2) {
  position: sticky;
  left: 0;
  z-index: 4;
  box-shadow: 1px 0 0 var(--border-light);
}

.result-table tbody .result-row > td:nth-child(2) {
  position: sticky;
  left: 0;
  z-index: 1;
  background: var(--card-bg);
  box-shadow: 1px 0 0 var(--border-light);
}

.result-table tbody .result-row:hover > td:nth-child(2) {
  background: linear-gradient(var(--rust-wash), var(--rust-wash)), var(--card-bg);
}

.result-table tbody .result-row:active > td:nth-child(2) {
  background: linear-gradient(var(--rust-wash-strong), var(--rust-wash-strong)), var(--card-bg);
}

/* 空结果行（查询有返回但一行都没选中） */
.result-table td.table-empty {
  padding: 36px 12px;
  text-align: center;
  white-space: normal;
  color: var(--text-muted);
  font-size: 12.5px;
}

.result-table tbody tr:last-child td {
  border-bottom: none;
}

.result-row {
  cursor: pointer;
  transition: background-color var(--transition-fast);
}

.result-row:hover {
  background: var(--rust-wash);
}

.result-row:active {
  background: var(--rust-wash-strong);
}

/* ===== 固定操作列（加入自选） ===== */
/* 层级：th(2) < th-sticky(3)（表头最高，水平+垂直滚动都不被盖）；td-sticky(1) 仅水平滚动粘右 */
.th-sticky {
  position: sticky;
  right: 0;
  z-index: 3;
  background: var(--fog);
  box-shadow: -1px 0 0 var(--border-light);
}

.td-sticky {
  position: sticky;
  right: 0;
  z-index: 1;
  background: var(--card-bg);
  box-shadow: -1px 0 0 var(--border-light);
}

.result-row:hover .td-sticky {
  background: linear-gradient(var(--rust-wash), var(--rust-wash)), var(--card-bg);
}

.result-row:active .td-sticky {
  background: linear-gradient(var(--rust-wash-strong), var(--rust-wash-strong)), var(--card-bg);
}

.star-btn {
  padding: 3px 12px;
  border-radius: var(--radius-full);
  border: 1px solid var(--border);
  background: transparent;
  color: var(--text-secondary);
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
  transition: all var(--transition-fast);
}

.star-btn:hover {
  border-color: var(--rust);
  color: var(--rust);
  background: var(--apricot-wash);
}

.star-btn:active {
  transform: scale(0.96);
}

.star-btn.added {
  border-color: var(--success-edge);
  color: var(--green);
  background: var(--success-wash);
  cursor: default;
}

/* ===== 分页 ===== */
.pagination {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 14px;
  padding-top: 12px;
  flex-shrink: 0;
}

.page-btn {
  padding: 5px 16px;
  border-radius: var(--radius-full);
  border: 1px solid var(--border);
  background: transparent;
  color: var(--text-primary);
  font-size: 12px;
  cursor: pointer;
  transition: all var(--transition-fast);
}

.page-btn:hover:not(:disabled) {
  border-color: var(--rust);
  color: var(--rust);
  background: var(--apricot-wash);
}

.page-btn:active:not(:disabled) {
  transform: scale(0.97);
}

.page-btn:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}

.page-info {
  color: var(--text-muted);
  font-size: 12px;
}

/* ===== 空状态 / 首次加载：排版走全局 .state-block，这里只补卡片外观 ===== */
.empty-card,
.loading-card {
  flex: 1;
  min-height: 240px;
  background: var(--card-bg);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-card);
}
</style>
