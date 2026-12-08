/**
 * 一目均衡表（Ichimoku Kinko Hyo）纯函数 —— 五条线 + 云 + 当前形态判定。
 *
 * 标准参数 9 / 26 / 52：
 *   转换线 Tenkan = (最近 9 根最高 + 最低) / 2
 *   基准线 Kijun = (最近 26 根最高 + 最低) / 2
 *   先行带A SpanA = (转换线 + 基准线) / 2，**前移 26 根**绘制
 *   先行带B SpanB = (最近 52 根最高 + 最低) / 2，**前移 26 根**绘制
 *   迟行线 Chikou = 收盘价，**后移 26 根**绘制（即当前收盘与 26 根前的比较）
 *
 * 对齐口径（重要）：
 *   返回的 `lines.senkouA/senkouB` 已按「前移」折算到**当根 K 线的下标**——
 *   即 `lines.senkouA[i]` 就是画在第 i 根上的值（源自原始第 i-26 根的计算结果），
 *   消费方直接与第 i 根的 time 配对即可，无需自己再位移。
 *   同理 `lines.chikou[i] = close[i+26]`（后移），末尾 26 根因无未来收盘而为 null。
 *   `lines.tenkan/kijun` 不位移，按原下标对齐。
 *   原始未位移序列另存于 `raw.*`，仅供内部/诊断，UI 与 AI 请用 `lines.*` 与 `latest`。
 *
 * 参数口径随 K 线周期变化：9/26/52 是「根」数，不是「日」——周K/分钟K 下同样按根计算。
 */

const DEFAULT_OPTIONS = { tenkan: 9, kijun: 26, spanB: 52, displacement: 26 };

function toArray(bars) {
  return Array.isArray(bars) ? bars : [];
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * 最近 period 根的最高 / 最低的中间值；不足 period 根返回 null。
 * @param {Array} bars
 * @param {number} period
 * @returns {(number|null)[]} 与输入等长
 */
function midRange(bars, period) {
  const n = bars.length;
  const out = new Array(n).fill(null);
  if (!(period > 0)) return out;
  for (let i = 0; i < n; i++) {
    if (i < period - 1) continue;
    let hi = -Infinity;
    let lo = Infinity;
    let ok = true;
    for (let j = i - period + 1; j <= i; j++) {
      const h = num(bars[j]?.high);
      const l = num(bars[j]?.low);
      if (h === null || l === null) { ok = false; break; }
      if (h > hi) hi = h;
      if (l < lo) lo = l;
    }
    out[i] = ok ? (hi + lo) / 2 : null;
  }
  return out;
}

/**
 * 计算一目均衡表。
 * @param {Array<{high:number, low:number, close:number}>} bars 按时间正序
 * @param {object} [options] { tenkan, kijun, spanB, displacement }
 * @returns {{
 *   periods: object,
 *   ready: boolean,
 *   lines: { tenkan:(number|null)[], kijun:(number|null)[], senkouA:(number|null)[], senkouB:(number|null)[], chikou:(number|null)[] },
 *   raw: { tenkan:(number|null)[], kijun:(number|null)[], senkouA:(number|null)[], senkouB:(number|null)[], close:(number|null)[] },
 *   latest: { price:number|null, tenkan:number|null, kijun:number|null, senkouA:number|null, senkouB:number|null },
 *   cloud: { upper:number|null, lower:number|null, position:('above'|'inside'|'below'|null), bullish:(boolean|null) },
 *   tk: { tenkanAbove:(boolean|null), cross:('golden'|'dead'|null), crossBarsAgo:(number|null) },
 *   chikou: { above:(boolean|null) },
 *   threeRoles: { bullish:boolean, bearish:boolean }
 * }}
 */
export function ichimoku(bars, options = {}) {
  const { tenkan, kijun, spanB, displacement } = { ...DEFAULT_OPTIONS, ...options };
  const src = toArray(bars);
  const n = src.length;

  const close = src.map((b) => num(b?.close));
  const tenkanRaw = midRange(src, tenkan);
  const kijunRaw = midRange(src, kijun);
  const spanBRaw = midRange(src, spanB);
  const spanARaw = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    const t = tenkanRaw[i];
    const k = kijunRaw[i];
    spanARaw[i] = t !== null && k !== null ? (t + k) / 2 : null;
  }

  // 前移位移：画在第 i 根的值 = 原始第 i-displacement 根的先行带
  const senkouAPlot = new Array(n).fill(null);
  const senkouBPlot = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    const j = i - displacement;
    if (j >= 0) {
      senkouAPlot[i] = spanARaw[j];
      senkouBPlot[i] = spanBRaw[j];
    }
  }

  // 后移位移：迟行线画在第 i 根的值 = 第 i+displacement 根收盘
  const chikouPlot = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    const j = i + displacement;
    if (j < n) chikouPlot[i] = close[j];
  }

  const last = n - 1;
  const price = last >= 0 ? close[last] : null;
  const latestTenkan = last >= 0 ? tenkanRaw[last] : null;
  const latestKijun = last >= 0 ? kijunRaw[last] : null;
  const latestSenkouA = last >= 0 ? senkouAPlot[last] : null;
  const latestSenkouB = last >= 0 ? senkouBPlot[last] : null;

  // 云：当前根上下沿（先行带已折算到当前下标）
  let upper = null;
  let lower = null;
  let position = null;
  let bullishCloud = null;
  if (latestSenkouA !== null && latestSenkouB !== null) {
    upper = Math.max(latestSenkouA, latestSenkouB);
    lower = Math.min(latestSenkouA, latestSenkouB);
    bullishCloud = latestSenkouA > latestSenkouB;
    if (price !== null) {
      position = price > upper ? "above" : price < lower ? "below" : "inside";
    }
  }

  // 转换线 vs 基准线（当前值，不位移）
  let tenkanAbove = null;
  if (latestTenkan !== null && latestKijun !== null) {
    tenkanAbove = latestTenkan > latestKijun;
  }

  // 最近一次 TK 交叉：在 displacement 根内回溯
  let cross = null;
  let crossBarsAgo = null;
  const lookback = Math.max(1, displacement);
  for (let back = 1; back <= lookback && last - back >= 1; back++) {
    const i = last - back;
    const prevT = tenkanRaw[i - 1];
    const prevK = kijunRaw[i - 1];
    const currT = tenkanRaw[i];
    const currK = kijunRaw[i];
    if (prevT === null || prevK === null || currT === null || currK === null) continue;
    const prevDiff = prevT - prevK;
    const currDiff = currT - currK;
    if (prevDiff <= 0 && currDiff > 0) { cross = "golden"; crossBarsAgo = back; break; }
    if (prevDiff >= 0 && currDiff < 0) { cross = "dead"; crossBarsAgo = back; break; }
  }

  // 迟行线：当前收盘 vs displacement 根前收盘
  let chikouAbove = null;
  const chikouRef = last - displacement;
  if (price !== null && chikouRef >= 0 && close[chikouRef] !== null) {
    chikouAbove = price > close[chikouRef];
  }

  const ready = n >= spanB + displacement && latestSenkouA !== null && latestSenkouB !== null;

  // 三役：转换线>基准线 && 迟行>26前收盘 && 价格>云
  const threeRoles = {
    bullish: tenkanAbove === true && chikouAbove === true && position === "above",
    bearish: tenkanAbove === false && chikouAbove === false && position === "below",
  };

  return {
    periods: { tenkan, kijun, spanB, displacement },
    ready,
    lines: {
      tenkan: tenkanRaw,
      kijun: kijunRaw,
      senkouA: senkouAPlot,
      senkouB: senkouBPlot,
      chikou: chikouPlot,
    },
    raw: { tenkan: tenkanRaw, kijun: kijunRaw, senkouA: spanARaw, senkouB: spanBRaw, close },
    latest: {
      price,
      tenkan: latestTenkan,
      kijun: latestKijun,
      senkouA: latestSenkouA,
      senkouB: latestSenkouB,
    },
    cloud: { upper, lower, position, bullish: bullishCloud },
    tk: { tenkanAbove, cross, crossBarsAgo },
    chikou: { above: chikouAbove },
    threeRoles,
  };
}

/**
 * 三役逐根序列 + 当前好転时点（选股扫描用）
 *
 * 三役好転 = 转换线 > 基准线 且 迟行在 displacement 根前收盘上 且 价格在云上。
 * `series[i]` 与 i 根 K 线一一对齐；云未成形 / 迟行缺参照的根为 null。
 *
 * 为什么单独给「时点」：只看当前三役会把「已经好転 30 根」与「昨天刚转」混为一谈，
 * 选股更需要后者（好転した日）。`bullishSince` 是当前连续好転段的起点下标，
 * `bullishBarsAgo` 是距今根数，`isFresh` 表示起点落在最近 `lookback` 根内。
 * 若好転段从数据第一根有效 K 线就开始（之前无可比较的 K），`sinceConfirmed=false`，
 * 调用方应表述为「至少 N 根前」而不是断言「N 根前刚转」。
 *
 * @param {ReturnType<typeof ichimoku>} res
 * @param {number} [lookback=5] 「刚转」的回看根数
 * @returns {{
 *   series: Array<null|{position:'above'|'inside'|'below', above:boolean, below:boolean,
 *     tenkanAbove:boolean, chikouAbove:boolean, count:number, bullish:boolean, bearish:boolean}>,
 *   latest: object|null,
 *   validCount: number,
 *   bullishSince: number|null,
 *   bullishBarsAgo: number|null,
 *   sinceConfirmed: boolean,
 *   isFresh: boolean
 * }}
 */
export function threeRolesSeries(res, lookback = 5) {
  const empty = {
    series: [],
    latest: null,
    validCount: 0,
    bullishSince: null,
    bullishBarsAgo: null,
    sinceConfirmed: false,
    isFresh: false,
  };
  if (!res || !Array.isArray(res.lines?.tenkan)) return empty;

  const tenkan = res.lines.tenkan;
  const kijun = res.lines.kijun;
  const senkouA = res.lines.senkouA;
  const senkouB = res.lines.senkouB;
  const close = Array.isArray(res.raw?.close) ? res.raw.close : [];
  const displacement = Number(res.periods?.displacement) || 26;
  const freshWithin = Number.isFinite(lookback) && lookback >= 0 ? Math.floor(lookback) : 5;
  const n = close.length;

  const series = new Array(n).fill(null);
  let lastValid = -1;
  for (let i = 0; i < n; i++) {
    const a = senkouA?.[i];
    const b = senkouB?.[i];
    const t = tenkan[i];
    const k = kijun[i];
    const c = close[i];
    if (a == null || b == null || t == null || k == null || c == null) continue;
    // 迟行比较的是当前收盘 vs displacement 根前收盘；不到 displacement 根无从判定
    const ref = i - displacement;
    if (ref < 0 || close[ref] == null) continue;

    const upper = Math.max(a, b);
    const lower = Math.min(a, b);
    const above = c > upper;
    const below = c < lower;
    const tenkanAbove = t > k;
    const chikouAbove = c > close[ref];
    const count = (above ? 1 : 0) + (tenkanAbove ? 1 : 0) + (chikouAbove ? 1 : 0);
    series[i] = {
      position: above ? "above" : below ? "below" : "inside",
      above,
      below,
      tenkanAbove,
      chikouAbove,
      count,
      bullish: count === 3,
      bearish: below && !tenkanAbove && !chikouAbove,
    };
    lastValid = i;
  }

  if (lastValid < 0) return { ...empty, series };

  const latest = series[lastValid];
  let bullishSince = null;
  let sinceConfirmed = false;
  if (latest.bullish) {
    let start = lastValid;
    while (start - 1 >= 0 && series[start - 1]?.bullish) start -= 1;
    bullishSince = start;
    sinceConfirmed = start - 1 >= 0 && series[start - 1] !== null;
  }
  const bullishBarsAgo = bullishSince === null ? null : lastValid - bullishSince;

  return {
    series,
    latest,
    validCount: series.filter(Boolean).length,
    bullishSince,
    bullishBarsAgo,
    sinceConfirmed,
    isFresh: latest.bullish && bullishBarsAgo !== null && bullishBarsAgo <= freshWithin,
  };
}

/** 云位置的中文标签 */
export function cloudPositionLabel(position) {
  if (position === "above") return "云上";
  if (position === "below") return "云下";
  if (position === "inside") return "云中";
  return "--";
}

/**
 * 综合多空倾向（把五条线收敛成一个「看多 / 看空 / 中性」结论）。
 *
 * 四项独立计分，各 +1（偏多）/ −1（偏空）/ 0（中性）：
 *   ① 价格相对云（云上 +1 / 云下 −1 / 云中 0）
 *   ② 转换线 vs 基准线（转在上 +1 / 转在下 −1）
 *   ③ 迟行线 vs 26 根前收盘（在上 +1 / 在下 −1）
 *   ④ 云色（先行带A 在 B 上 +1 / 在下 −1）
 * 合计 −4 ~ +4：≥ +2 判「看多」，≤ −2 判「看空」，其余「中性」。
 *
 * 云未成形（`ready=false`，即不足 78 根）时无法可靠判定，一律返回「中性」并置 `complete=false`，
 * 不拿残缺信号硬凑结论。**结论是形态倾向，不是买卖建议。**
 *
 * @param {ReturnType<typeof ichimoku>} res
 * @returns {{ verdict:'看多'|'看空'|'中性', score:number, complete:boolean, bullCount:number, bearCount:number }}
 */
export function ichimokuBias(res) {
  if (!res || !res.ready) {
    return { verdict: "中性", score: 0, complete: false, bullCount: 0, bearCount: 0 };
  }
  const sig = [];
  sig.push(res.cloud.position === "above" ? 1 : res.cloud.position === "below" ? -1 : 0);
  sig.push(res.tk.tenkanAbove === true ? 1 : res.tk.tenkanAbove === false ? -1 : 0);
  sig.push(res.chikou.above === true ? 1 : res.chikou.above === false ? -1 : 0);
  sig.push(res.cloud.bullish === true ? 1 : res.cloud.bullish === false ? -1 : 0);
  const score = sig.reduce((a, b) => a + b, 0);
  const bullCount = sig.filter((s) => s > 0).length;
  const bearCount = sig.filter((s) => s < 0).length;
  const verdict = score >= 2 ? "看多" : score <= -2 ? "看空" : "中性";
  return { verdict, score, complete: true, bullCount, bearCount };
}
