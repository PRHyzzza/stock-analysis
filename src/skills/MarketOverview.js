/**
 * MarketOverview Skill
 * 市场全景数据：实时热榜
 * 用于判断当日热点题材、市场情绪
 */
import { invoke } from "@tauri-apps/api/core";
import { getFuyaoKey } from "../utils/fuyao.js";

export default {
  name: "market-overview",
  description: "获取市场全景数据（热榜）",

  tools: [
    {
      type: "function",
      function: {
        name: "get_hot_list",
        description:
          "获取当日实时热榜（同花顺人气榜），返回热度排名靠前的股票，含热度值、涨跌幅、" +
          "排名变化、概念标签。用于判断市场热点题材、人气龙头股、情绪方向。",
        parameters: {
          type: "object",
          properties: {},
        },
      },
    },
    {
      type: "function",
      function: {
        name: "get_skyrocket_list",
        description:
          "获取 A 股热度排名飙升榜（同花顺官方）：排名上升最快的股票，含热度值、涨跌幅、排名变化。" +
          "period：day 日榜（默认）/ hour 小时榜。适合捕捉盘中/当日热度快速升温的标的。",
        parameters: {
          type: "object",
          properties: {
            period: {
              type: "string",
              enum: ["day", "hour"],
              description: "day 日榜 / hour 小时榜",
            },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "get_hot_history",
        description:
          "获取指定自然日的历史热股榜（同花顺官方，仅一年内，最多 30 条）：排名、代码、名称。" +
          "date 格式 yyyy-MM-dd，留空取昨日。用于对比今天与过去的热度变化。",
        parameters: {
          type: "object",
          properties: {
            date: { type: "string", description: "自然日 yyyy-MM-dd，留空取昨日" },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "get_hot_rank_trend",
        description:
          "获取单只 A 股近期的热榜排名走势（同花顺官方）：日期与排名点位（排名越小越靠前）。" +
          "days 为自然日窗口（默认 14，最多 365）。用于判断个股人气是在升温还是退潮。",
        parameters: {
          type: "object",
          properties: {
            code: { type: "string", description: "6 位 A 股代码" },
            days: { type: "number", description: "回溯自然日数，默认 14" },
          },
          required: ["code"],
        },
      },
    },
  ],

  toolImpl: {
    async get_hot_list() {
      try {
        return JSON.stringify(await invoke("get_hot_list", { apiKey: getFuyaoKey() }), null, 2);
      } catch (e) {
        return `[错误] 获取热榜失败: ${e}`;
      }
    },
    async get_skyrocket_list({ period } = {}) {
      try {
        const data = await invoke("get_skyrocket_list", {
          period: period || "day",
          apiKey: getFuyaoKey(),
        });
        return JSON.stringify(data, null, 2);
      } catch (e) {
        return `[错误] 获取飙升榜失败: ${e}`;
      }
    },
    async get_hot_history({ date } = {}) {
      try {
        const data = await invoke("get_hot_history", {
          date: date || null,
          apiKey: getFuyaoKey(),
        });
        return JSON.stringify(data, null, 2);
      } catch (e) {
        return `[错误] 获取历史热股榜失败: ${e}`;
      }
    },
    async get_hot_rank_trend({ code, days } = {}) {
      try {
        const c = String(code ?? "").trim().replace(/\.(SH|SZ|BJ)$/i, "");
        const data = await invoke("get_hot_rank_trend", {
          code: c,
          days: days || 14,
          apiKey: getFuyaoKey(),
        });
        return JSON.stringify(data, null, 2);
      } catch (e) {
        return `[错误] 获取热榜排名走势失败: ${e}`;
      }
    },
  },

  systemPrompt: `## 市场全景
\`get_hot_list\` 返回人气热榜（热度值、涨跌幅、排名变化、概念标签），反映短线情绪与题材热度，可用于判断：当日主线题材、资金是否聚焦、热点轮动节奏。分析大盘环境或题材热点时优先调用。
\`get_skyrocket_list\` 返回热度飙升榜（day 日榜 / hour 小时榜），用于发现热度快速升温的标的；\`get_hot_history\` 查历史某日热股榜；\`get_hot_rank_trend\` 查单只股近期排名走势（判断人气升温/退潮）。榜单只是人气与关注度描述，不是买卖信号。`,
};
