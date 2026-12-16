/**
 * StockIntel Skill
 * 同花顺短线情报：异动解读 / 龙虎榜 / 所属板块 / 异动监控 / 集合竞价
 *
 * 这些数据都来自同花顺官方接口（需 API Key），只描述已发生的事实，
 * 不构成买卖建议；异动解读与竞价机会为上游自动生成内容，引用时注明来源。
 */
import { invoke } from "@tauri-apps/api/core";
import { getFuyaoKey } from "../utils/fuyao.js";

/** 统一做 A 股代码清洗（去前后缀），避免模型传 600519.SH 这种带后缀代码 */
function cleanCode(raw) {
  return String(raw ?? "")
    .trim()
    .replace(/^(sh|sz|bj)/i, "")
    .replace(/\.(sh|sz|bj)$/i, "");
}

function cleanCodes(raw) {
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : [];
  return list.map(cleanCode).filter(Boolean);
}

export default {
  name: "stock-intel",
  description: "短线情报（异动解读、龙虎榜、所属板块、异动监控、集合竞价）",

  tools: [
    {
      type: "function",
      function: {
        name: "get_anomaly_analysis",
        description:
          "获取 A 股当日异动解读（同花顺官方）：返回股票代码/名称、异动标签（涨停/跌停/大涨等）、" +
          "关键词与成段原因解读（含板块表现、公告、题材归因）。codes 为空取当日全部异动，否则按股票批量查（≤50 只）。" +
          "内容为上游自动生成，仅供参考，涉及公告请以官方公告核实。",
        parameters: {
          type: "object",
          properties: {
            codes: {
              type: "array",
              items: { type: "string" },
              description: "可选，6 位 A 股代码列表，如 [\"600519\"]；留空取当日全部异动",
            },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "get_dragon_tiger_list",
        description:
          "获取 A 股龙虎榜榜单（同花顺官方，仅一年内数据）：date 为交易日 yyyy-MM-dd（留空取最近交易日，" +
          "非交易日会报错）；board_type：all=全部 / org=机构榜 / hot_money=游资榜。" +
          "返回每股涨跌幅、净买额与占比（元/百分数）、机构买卖家数、游资净买额、概念板与涨停原因；" +
          "hot_money 返回游资席位聚合及席位对个股的净买额。金额单位为元。",
        parameters: {
          type: "object",
          properties: {
            date: { type: "string", description: "交易日 yyyy-MM-dd，留空取最近交易日" },
            board_type: {
              type: "string",
              enum: ["all", "org", "hot_money"],
              description: "榜单类型：all 全部 / org 机构榜 / hot_money 游资榜",
            },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "get_stock_sectors",
        description:
          "按 A 股代码批量反查所属同花顺行业/概念/地域/特色板块（每批最多 100 只），" +
          "返回板块代码（如 881273.TI 白酒）、名称与类型。用于判断个股所属板块与题材归属。",
        parameters: {
          type: "object",
          properties: {
            codes: {
              type: "array",
              items: { type: "string" },
              description: "6 位 A 股代码列表（必填，最多 100 只）",
            },
            kind: {
              type: "string",
              enum: ["industry", "cn_concept", "region", "tszs"],
              description: "可选：industry 行业 / cn_concept 概念 / region 地域 / tszs 特色，留空返回全部四类",
            },
          },
          required: ["codes"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "get_abnormal_monitor",
        description:
          "获取当前严重异动 / 重点监控股票记录（同花顺官方）：股票代码、名称、标签与监控起止日期（yyyy-MM-dd）。" +
          "用于评估短线交易风险（被监控个股波动与监管风险更高）。",
        parameters: { type: "object", properties: {} },
      },
    },
    {
      type: "function",
      function: {
        name: "get_auction_snapshot",
        description:
          "获取 A 股集合竞价快照（同花顺官方，≤100 只）：竞价价格、竞价涨跌幅（百分数）、竞价量额、" +
          "未匹配量、竞价换手率、竞价量比、昨收/开盘/最新价。stage：final 终态（9:25 后）/ live 实时。",
        parameters: {
          type: "object",
          properties: {
            codes: {
              type: "array",
              items: { type: "string" },
              description: "6 位 A 股代码列表（必填，≤100 只）",
            },
            stage: {
              type: "string",
              enum: ["final", "live"],
              description: "final 终态（默认）/ live 实时",
            },
          },
          required: ["codes"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "get_auction_opportunities",
        description:
          "筛选 A 股集合竞价机会（同花顺官方）：返回股票、机会类型（如竞价抢筹/涨停试盘等）、时间、" +
          "竞价价格与涨跌幅（百分数）、竞价成交额。date 为 yyyy-MM-dd，留空取实时/最近可用交易日；最多 20 条。" +
          "为上游自动标记，仅供参考。",
        parameters: {
          type: "object",
          properties: {
            date: { type: "string", description: "可选日期 yyyy-MM-dd，留空取最近" },
            limit: { type: "number", description: "返回条数 1-20，默认 20" },
          },
        },
      },
    },
  ],

  toolImpl: {
    async get_anomaly_analysis({ codes } = {}) {
      try {
        const list = cleanCodes(codes);
        const data = await invoke("get_anomaly_analysis", {
          codes: list.length ? list : null,
          apiKey: getFuyaoKey(),
        });
        if (!Array.isArray(data) || data.length === 0) {
          return "[空结果] 当日没有匹配的异动解读";
        }
        return JSON.stringify(data, null, 2);
      } catch (e) {
        return `[错误] 获取异动解读失败: ${e}`;
      }
    },

    async get_dragon_tiger_list({ date, board_type } = {}) {
      try {
        const data = await invoke("get_dragon_tiger_list", {
          date: date || null,
          boardType: board_type || "all",
          apiKey: getFuyaoKey(),
        });
        // 游资榜/机构榜列表可能很大，工具结果预算会截断；这里先把最关键的字段保留
        const payload = data || {};
        if (Array.isArray(payload.stocks) && payload.stocks.length > 0) {
          payload.stocks = payload.stocks.slice(0, 40);
        }
        if (Array.isArray(payload.hotMoney)) {
          payload.hotMoney = payload.hotMoney.slice(0, 20).map((seat) => ({
            ...seat,
            stocks: (seat.stocks || []).slice(0, 20),
          }));
        }
        return JSON.stringify(payload, null, 2);
      } catch (e) {
        return `[错误] 获取龙虎榜失败: ${e}`;
      }
    },

    async get_stock_sectors({ codes, kind } = {}) {
      try {
        const list = cleanCodes(codes);
        if (!list.length) return "[错误] 需要至少一个 A 股代码";
        const data = await invoke("get_stock_sectors", {
          codes: list,
          kind: kind || null,
          apiKey: getFuyaoKey(),
        });
        return JSON.stringify(data, null, 2);
      } catch (e) {
        return `[错误] 获取所属板块失败: ${e}`;
      }
    },

    async get_abnormal_monitor() {
      try {
        const data = await invoke("get_abnormal_monitor", { apiKey: getFuyaoKey() });
        if (!Array.isArray(data) || data.length === 0) return "[空结果] 当前无严重异动/重点监控记录";
        return JSON.stringify(data, null, 2);
      } catch (e) {
        return `[错误] 获取异动监控失败: ${e}`;
      }
    },

    async get_auction_snapshot({ codes, stage } = {}) {
      try {
        const list = cleanCodes(codes);
        if (!list.length) return "[错误] 需要至少一个 A 股代码";
        const data = await invoke("get_auction_snapshot", {
          codes: list,
          stage: stage || "final",
          apiKey: getFuyaoKey(),
        });
        return JSON.stringify(data, null, 2);
      } catch (e) {
        return `[错误] 获取集合竞价快照失败: ${e}`;
      }
    },

    async get_auction_opportunities({ date, limit } = {}) {
      try {
        const data = await invoke("get_auction_opportunities", {
          date: date || null,
          limit: limit || 20,
          apiKey: getFuyaoKey(),
        });
        return JSON.stringify(data, null, 2);
      } catch (e) {
        return `[错误] 获取集合竞价机会失败: ${e}`;
      }
    },
  },

  systemPrompt: `## 短线情报（同花顺官方）
- \`get_anomaly_analysis\`：当日个股异动原因解读（标签/关键词/原因正文）。问「为什么涨停/大跌/异动」时优先调用（传该股代码）；需要当日全部异动时留空 codes。上游解读为自动生成内容，引用时注明「同花顺异动解读」，涉及具体公告/数字以官方公告为准。
- \`get_dragon_tiger_list\`：龙虎榜（all/org/hot_money），看机构与游资净买卖、上榜原因。金额单位为元。榜单是收盘后统计，不是买卖信号。
- \`get_stock_sectors\`：个股所属行业/概念板块，用于说明股票题材归属与板块联动。
- \`get_abnormal_monitor\`：当前严重异动/重点监控名单，用于提示短线监管风险。
- \`get_auction_snapshot\`：集合竞价快照（竞价价/涨跌幅/量额/未匹配量/量比）；\`get_auction_opportunities\`：竞价机会（如竞价抢筹）。竞价机会为上游自动标记，仅作参考，不是买卖建议。`,
};
