/**
 * AI 上下文预算纯函数（从 useAiAnalysis.js 拆出，便于 node --test 单测）
 */

/** 历史消息字符预算 */
const HISTORY_CHAR_BUDGET = 6000;

/**
 * 按字符预算裁剪历史消息（从最新往前保留，总字符不超过 maxChars，至少保留最后一条）
 * 防止长对话 token 超限，控制成本
 */
export function trimMessagesToBudget(messages, maxChars = HISTORY_CHAR_BUDGET) {
  const result = [];
  let total = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const len = (messages[i].content || "").length;
    if (result.length > 0 && total + len > maxChars) break;
    result.unshift(messages[i]);
    total += len;
  }
  return result;
}

/**
 * 单个工具结果的字符上限：分时一次约 3 万字符、K 线上万字符，
 * 10 轮 Agent 循环全量重发会让上下文迅速膨胀，按工具类型截断
 */
export const TOOL_RESULT_MAX_CHARS = {
  get_stock_intraday: 6000,   // 分时约 240 点 → 约 60 点
  get_stock_kline: 8000,      // K 线约 120 根 → 约 60 根
  get_stock_money_flow: 3000,
  get_hot_list: 6000,
  web_fetch: 8000,
  stock_screener: 8000,
  get_stock_financial: 4000,
  get_dragon_tiger_list: 6000,
  get_financial_indicators: 4000,
  get_stock_notices: 4000,
  get_stock_news: 5000,
  get_notice_detail: 5000,
  get_skyrocket_list: 6000,
  get_hot_history: 4000,
};
const DEFAULT_TOOL_MAX_CHARS = 6000;
export const OMIT_MARK = "\n…（内容过长，已省略；如需完整数据请缩小范围后重查）";

/** 把对象/数组 JSON 按项截断到 max 以内，标 truncated/shown/total；无法结构化时返回 null */
function truncateJson(text, max) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const tryArray = (items, build) => {
    for (let n = items.length - 1; n >= 0; n--) {
      const out = build(n);
      if (out.length <= max) return out;
    }
    return null;
  };
  if (Array.isArray(parsed)) {
    return tryArray(parsed, (n) => JSON.stringify({
      truncated: true, shown: n, total: parsed.length, items: parsed.slice(0, n),
    }));
  }
  if (parsed && typeof parsed === "object") {
    // 取最长的数组字段按项截断，其余字段保留
    const key = Object.keys(parsed)
      .filter((k) => Array.isArray(parsed[k]))
      .sort((a, b) => parsed[b].length - parsed[a].length)[0];
    if (!key) return null;
    const arr = parsed[key];
    return tryArray(arr, (n) => JSON.stringify({
      ...parsed, [key]: arr.slice(0, n), truncated: true, shown: n, total: arr.length,
    }));
  }
  return null;
}

/**
 * 按工具名结构化截断工具结果：能解析 JSON 就按项截断并标 truncated，
 * 避免把 JSON 从中间切断让模型误把半截数据当完整；非 JSON 才退回字符串截断。
 */
export function truncateToolResult(fnName, result, max = TOOL_RESULT_MAX_CHARS[fnName] ?? DEFAULT_TOOL_MAX_CHARS) {
  const text = typeof result === "string" ? result : JSON.stringify(result ?? "");
  if (!text || text.length <= max) return text;
  const structured = truncateJson(text, max);
  if (structured != null) return structured;
  return text.slice(0, max) + OMIT_MARK;
}

/** 单次请求总字符预算（system + 历史 + 工具结果合计） */
export const CONTEXT_CHAR_BUDGET = 48000;
export const STUB_TOOL_CONTENT = "[已省略：较早的工具结果，超出上下文预算]";

function contextChars(list) {
  return list.reduce((n, m) => n + (typeof m.content === "string" ? m.content.length : 0), 0);
}

/**
 * 上下文总预算裁剪：超限时把最旧的工具结果替换为占位文本。
 * 不直接删除 tool 消息——tool_calls 与 role:tool 必须成对，删除会导致 API 报错
 */
export function stubOldToolResults(list, maxChars = CONTEXT_CHAR_BUDGET) {
  while (contextChars(list) > maxChars) {
    // 用内容比对判断「已占位」，不给消息对象加内部字段——避免把 _stubbed 之类的
    // 私有字段一起发到 API（部分实现会因未知字段 400）并写进本地会话存档
    const idx = list.findIndex(
      (m, i) => i > 0 && m.role === "tool" && m.content !== STUB_TOOL_CONTENT,
    );
    if (idx < 0) break;
    list[idx] = { ...list[idx], content: STUB_TOOL_CONTENT };
  }
  return list;
}
