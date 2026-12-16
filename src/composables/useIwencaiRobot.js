/**
 * useIwencaiRobot — 问财自然语言选股（首屏 get-robot-data + 翻页 render 网关）
 *
 * 凭证与查询核心已下沉到 iwencaiClient.js（ensureV / resetV / isRateLimited / isVCredentialError / queryIwencai / queryIwencaiPage），
 * 本文件只保留弹窗侧的响应式状态（data/loading/error）、竞态保护与结果规范化工具。
 * 共享模块同样服务于 AI 工具 stock_screener（skills/IwencaiSelect.js）。
 */

import { ref } from "vue";
import { queryIwencai, queryIwencaiPage, resetV, ensureV, isVCredentialError } from "./iwencaiClient.js";
import { inferMarket } from "../utils/market.js";

/**
 * 问财自然语言选股
 * @returns {{ data, loading, error, vError, search, goPage, warmV }}
 */
export function useIwencaiRobot() {
  const data = ref(null); // { columns, datas, condition, token, rowCount, question, context }
  const loading = ref(false);
  const error = ref("");
  const vError = ref(false); // v 获取失败标记（用于 UI 提示）

  let requestSeq = 0; // 竞态保护：只接受最后一次请求结果

  /** 统一的失败状态处理；返回是否已为当前请求（未被新请求覆盖） */
  function handleError(seq, e, { keepData = false } = {}) {
    if (seq !== requestSeq) return false;
    const msg = String(e);
    // 仅凭证/风控类错误才提示「凭证失效」并重置缓存：
    // 不可匹配裸 "v"（invoke 错误文案几乎总含字母 v，会误判并让 chameleon.js 反复重新注入）
    if (isVCredentialError(msg)) {
      vError.value = true;
      // v 可能已过期：重置缓存，下次搜索重新注入 chameleon.js 生成新凭证
      resetV();
    }
    error.value = msg;
    if (!keepData) data.value = null;
    return true;
  }

  async function search(question, page = 1, perpage = 50) {
    if (!question || !question.trim()) return;
    const seq = ++requestSeq;
    loading.value = true;
    error.value = "";
    vError.value = false;
    try {
      // 403 风控换 v 重试、会话级查询缓存在 iwencaiClient 内部处理
      const result = await queryIwencai(question, page, perpage);
      if (seq !== requestSeq) return;
      data.value = result;
    } catch (e) {
      handleError(seq, e);
    } finally {
      if (seq === requestSeq) loading.value = false;
    }
  }

  /**
   * 服务端翻页：用当前结果携带的 context 调 render 网关
   * 失败保留旧数据（翻页失败不清空表格），返回是否成功
   */
  async function goPage(page, perpage = 100) {
    const context = data.value?.context;
    if (!context) return false;
    const seq = ++requestSeq;
    loading.value = true;
    error.value = "";
    vError.value = false;
    try {
      const result = await queryIwencaiPage(context, page, perpage);
      if (seq !== requestSeq) return false;
      data.value = result;
      return true;
    } catch (e) {
      handleError(seq, e, { keepData: true });
      return false;
    } finally {
      if (seq === requestSeq) loading.value = false;
    }
  }

  return { data, loading, error, vError, search, goPage, warmV: ensureV };
}

/**
 * 从问财结果中提取关键信息
 * 真实结构：columns 为列定义，datas 为对象数组（每行是 中文列名 → 值 的 map）
 * @param {object} result — { columns, datas }
 * @returns {{ columns: Array<{label, key, name, unit, type}>, rows: Array<Record<string, any>> }}
 */
/** 清洗问财列名：服务端用 {(}...{/}...{)}、{-} 等占位符表示运算符号 */
function cleanColumnName(name, key) {
  return String(name || key || "")
    .replace(/\{([()+\-*\/])\}/g, "$1")
    .trim();
}

export function normalizeIwencaiResult(result) {
  if (!result?.columns || !result?.datas) return { columns: [], rows: [] };
  // 内部列（website 同样不展示）：code 与 股票代码 重复，market_code 仅内部市场标识
  const HIDDEN_COL_KEYS = new Set(["code", "market_code"]);
  // 按列标识去重：问财偶发返回重复列（如同名条件出现两次），按 key 保首个
  const seen = new Set();
  const prepared = [];
  for (const col of result.columns) {
    const id = col.key ?? col.label ?? col.name;
    if (id == null || seen.has(id)) continue;
    if (HIDDEN_COL_KEYS.has(String(col.key ?? ""))) continue;
    seen.add(id);
    prepared.push({ ...col, name: cleanColumnName(col.name, col.key) });
  }
  // 同名多列（如不同报告期净利润/涨停日期）追加 key 中的日期区间区分
  const nameCounts = new Map();
  for (const col of prepared) {
    nameCounts.set(col.name, (nameCounts.get(col.name) || 0) + 1);
  }
  const columns = prepared.map((col) => {
    if (nameCounts.get(col.name) > 1) {
      const suffix = (String(col.key ?? "").match(/\[[^\]]+\]/g) || []).join("");
      if (suffix) return { ...col, name: `${col.name} ${suffix}` };
    }
    return col;
  });
  return { columns, rows: result.datas };
}

/**
 * 从行数据中解析股票代码
 * 问财格式："股票代码": "301565.SZ"（带后缀），"code": "301565"（6 位纯数字）
 * @returns {{ code: string, market: string } | null}
 */
export function parseIwencaiCode(row) {
  // 优先取带后缀的 股票代码 字段，回退 6 位纯数字 code
  const raw = String(row["股票代码"] ?? row.code ?? "");
  if (!raw) return null;
  const clean = raw.trim();
  const m = clean.match(/^(\d{6})(?:\.(SH|SZ|BJ))?$/i);
  if (!m) return null;
  // 市场判定统一走 inferMarket，避免「非 SH 即 SZ」把北交所误判为深市
  return { code: m[1], market: inferMarket(m[1]) };
}
