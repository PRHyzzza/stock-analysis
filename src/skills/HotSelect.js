/**
 * HotSelect Skill
 * 「热榜选股」面板的存在感、口径与边界（PROJECT.md §7.38）。
 *
 * 本 skill **不提供任何工具**：面板结果只缓存在 localStorage，没有任何命令能读，
 * 所以这里只写给模型「面板在哪、怎么算、分数意味着什么、结果不在你手里」，
 * 防止 AI 编造「热榜选股的分数」或把选股分说成收益预测。
 *
 * 权重表由 `utils/hotSelect.js` 的 `HOT_SELECT_FACTORS` 生成——改权重只改那一个文件，
 * 本文件不复制权重数字（避免两处漂移）。
 */

import { HOT_SELECT_FACTORS, DEFAULT_HOT_SELECT_CONFIG as C } from "../utils/hotSelect.js";

/** 面板固定披露（必须与 useHotSelect.js 的 `disclosure` 逐字一致） */
export const HOT_SELECT_DISCLOSURE = "选股分 ≠ 收益预测；只产生候选，不自动下单。";

const factorTable = HOT_SELECT_FACTORS.map((f) => `  - ${f.name} +${f.weight}：${f.hint}`).join("\n");

const systemPrompt = `## 热榜选股面板（只产候选）

桌面端顶部操作区 \`[选股 热榜 画像]\` 分组的「热榜」按钮打开「热榜选股」面板（\`src/components/HotSelectModal.vue\` + \`useHotSelect.js\` + \`utils/hotSelect.js\`），口径见 PROJECT.md §7.38。

- **候选池**：同花顺热榜前 ${C.universeSize} 只（可调 10–50），名称含 ST 的一律剔除；**不做全市场扫描**。
- **打分**（默认门槛 ${C.minScore} 分、最多 ${C.maxCandidates} 只）：以下权重合计 140；另有题材加成 0–${C.sectorBoostMax} **先加**、市场情绪系数 0.90–1.10 **后乘**。
${factorTable}
- **硬过滤**（用户显式打开 \`strictFilters\` 才生效）：现价须高于今开、量比 ≥ ${C.volumeRatioMin}、MA5 不低于 MA20、流通市值 ≥ ${C.floatCapMin} 亿、近 ${C.limitUpLookback} 个交易日内没有涨停。
- **缺失数据**：量比 / 主力资金 / 分时均价 / 换手率 / 流通市值等缺失时，该项**不计分并记入 missing**，不补 0 分；本项目没有个股新闻、股东户数、竞价换手率数据源，iblog 的对应因子不参与。
- 边界：${HOT_SELECT_DISCLOSURE}

### 用这个面板时你必须遵守
1. **面板结果不在你的上下文里**：候选只缓存在 localStorage \`stock-analysis-hot-select\`，没有任何工具能读它。用户说「热榜选股里那几只」时，请他贴代码，或你自己用 \`get_hot_list\` + 行情/资金流工具按上述因子复算，并说明这是**你的复算**、分数可能与面板不同。
2. **不要替面板报分数**：具体选股分若不是你按因子逐项算出来的就不要给；给分就要能说出每一项的依据，缺的项标「该项缺失、未计分」。
3. **不得声称系统会自动下单**：热榜选股只产候选，加入自选与买入都由用户手动完成。
4. 不要说「80 分所以大概率涨」这类因果；只能说「在这套因子下得分较高，理由是……」。
`;

export default {
  name: "hot-select",
  description: "热榜选股面板口径与边界（只产候选，不自动下单）",
  tools: [],
  toolImpl: {},
  systemPrompt,
};
