/**
 * 多周期动量池纯函数（三周期涨幅排名前 10% 的交集）
 *
 * 口径来源：问财旧接口对「多个排名条件」只生效其中一条（实测三个条件各查均返回 558，
 * 合并查询也只返回 558），因此改为每个条件单独查询、全量翻页后按代码求交，
 * 结果与官网页面（逐条过滤交集）一致。
 */

export const MOMENTUM_CONDITIONS = Object.freeze([
  "过去250日涨幅排名前10%",
  "过去120日涨幅排名前10%",
  "过去50日涨幅排名前10%",
]);

/** 问财追加列：一级行业 + 均线/最低价 + KDJ（用于本地行业统计与技术信号判断，不额外请求接口） */
export const MOMENTUM_COLUMN_SUFFIX = "，所属同花顺一级行业，5日均线，10日均线，最低价，K值，D值，昨日K值，昨日D值";

/** 追加字段按条件拆分，避免单次问句列数过多触发问财未付费 chunk 上限 */
export const MOMENTUM_EXTRA_SUFFIXES = Object.freeze([
  "，量比，换手率，流通市值",
  "，昨日5日均线，昨日10日均线，今日6日RSI，昨日6日RSI",
  "，今日DIF值，昨日DIF值，今日DEA值，昨日DEA值",
]);

/** 价格在均线上方且偏离不超过该百分比视为「贴近」（与项目贴线口径一致） */
export const MA_NEAR_MAX_PCT = 3;
export const VOLUME_SHRINK_MAX_RATIO = 0.8;
export const VOLUME_BREAKOUT_MIN_RATIO = 1.5;
export const TURNOVER_MIN_PCT = 3;
export const TURNOVER_MAX_PCT = 15;

export const UNKNOWN_INDUSTRY = "未分类";

/** 单条件查询问句；index 用于分配额外列，需与 MOMENTUM_CONDITIONS 一一对应 */
export function momentumQuestion(condition, index = 0) {
  return `${condition}${MOMENTUM_COLUMN_SUFFIX}${MOMENTUM_EXTRA_SUFFIXES[index] || ""}`;
}

/**
 * 从问财列定义 key 的日期后缀提取行情快照日（取最大的截止日）
 * 如 "区间涨跌幅:前复权[20261009-20261217]" → "2026-12-17"
 */
export function extractSnapshotDate(columns) {
  let best = "";
  const re = /\[(\d{8})(?:-(\d{8}))?\]/g;
  for (const col of columns || []) {
    const key = String(col?.key || "");
    let m;
    while ((m = re.exec(key))) {
      const d = m[2] || m[1];
      if (d > best) best = d;
    }
  }
  if (!/^\d{8}$/.test(best)) return "";
  return `${best.slice(0, 4)}-${best.slice(4, 6)}-${best.slice(6, 8)}`;
}

function cleanCode(row) {
  const raw = String(row?.code ?? row?.["股票代码"] ?? "").trim();
  const m = raw.match(/^(\d{6})(?:\.(SH|SZ|BJ))?$/i);
  return m ? m[1] : "";
}

function finiteOrNull(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** 问财列 key 常带日期后缀（如 `5日均线[20261218]`），按前缀取值 */
function pickColumn(row, prefix) {
  if (!row) return null;
  if (row[prefix] != null) return row[prefix];
  for (const key of Object.keys(row)) {
    if (key.startsWith(`${prefix}[`) || key.startsWith(`${prefix}:`)) return row[key];
  }
  return null;
}

/** 同名列按日期后缀拆出最新一日与前一日的值（KDJ 的今日/昨日列 key 均为 `kdj(k值)[YYYYMMDD]`） */
function datedValues(row, marker) {
  const items = [];
  for (const key of Object.keys(row || {})) {
    if (!key.includes(marker)) continue;
    const m = key.match(/\[(\d{8})\]/);
    items.push({ date: m ? m[1] : "", value: finiteOrNull(row[key]) });
  }
  items.sort((a, b) => b.date.localeCompare(a.date));
  return { latest: items[0]?.value ?? null, prev: items[1]?.value ?? null };
}

/** KDJ 金叉：K 上穿 D（前一日 K<=D、当日 K>D） */
export function analyzeKdjCross({ k, d, prevK, prevD }) {
  const K = finiteOrNull(k);
  const D = finiteOrNull(d);
  if (K === null || D === null) return null;
  const pK = finiteOrNull(prevK);
  const pD = finiteOrNull(prevD);
  return {
    k: K,
    d: D,
    prevK: pK,
    prevD: pD,
    goldenCross: pK !== null && pD !== null && K > D && pK <= pD,
  };
}

/** MA5 上穿 MA10：昨日 MA5<=MA10、当日 MA5>MA10 */
export function analyzeMaCross({ ma5, ma10, prevMa5, prevMa10 }) {
  const m5 = finiteOrNull(ma5);
  const m10 = finiteOrNull(ma10);
  if (m5 === null || m10 === null) return null;
  const p5 = finiteOrNull(prevMa5);
  const p10 = finiteOrNull(prevMa10);
  return {
    ma5: m5,
    ma10: m10,
    prevMa5: p5,
    prevMa10: p10,
    goldenCross: p5 !== null && p10 !== null && m5 > m10 && p5 <= p10,
  };
}

/** MACD 金叉（DIF 上穿 DEA）；水上金叉要求 DIF、DEA 均在零轴上方 */
export function analyzeMacdCross({ diff, dea, prevDiff, prevDea }) {
  const d = finiteOrNull(diff);
  const e = finiteOrNull(dea);
  if (d === null || e === null) return null;
  const pd = finiteOrNull(prevDiff);
  const pe = finiteOrNull(prevDea);
  const goldenCross = pd !== null && pe !== null && d > e && pd <= pe;
  const waterAbove = d > 0 && e > 0;
  return {
    diff: d,
    dea: e,
    prevDiff: pd,
    prevDea: pe,
    goldenCross,
    waterAbove,
    waterGoldenCross: goldenCross && waterAbove,
  };
}

/** RSI6 低位回升：从 30 下方上穿，或位于 30~50 区间重新向上 */
export function analyzeRsiRebound({ rsi, prevRsi }) {
  const r = finiteOrNull(rsi);
  if (r === null) return null;
  const p = finiteOrNull(prevRsi);
  let rebound = false;
  if (p !== null) {
    const crossUp = p < 30 && r >= 30;
    const risingFromMid = p >= 30 && p <= 50 && r > p && r <= 50;
    rebound = crossUp || risingFromMid;
  }
  return { rsi: r, prevRsi: p, rebound };
}

/**
 * 均线贴线判断：最新价同时站上 MA5 与 MA10 时，识别「回踩」或「贴近」
 * - 回踩：当日最低价触及均线（<=MA10 优先，其次 MA5），最新价仍在两条线上方
 * - 贴近：未触及，但离任一条均线 <= MA_NEAR_MAX_PCT%，取更近的一条
 * @returns {null | {aboveBoth:boolean,kind:"pullback"|"near"|"",line:number,label:string,ma5:number,ma10:number,low:number|null,dist5:number,dist10:number}}
 */
export function analyzeMaSignal({ price, ma5, ma10, low }) {
  const p = finiteOrNull(price);
  const m5 = finiteOrNull(ma5);
  const m10 = finiteOrNull(ma10);
  const l = finiteOrNull(low);
  if (p === null || m5 === null || m10 === null || m5 <= 0 || m10 <= 0) return null;
  if (p < m5 || p < m10) return null;

  const dist5 = ((p - m5) / m5) * 100;
  const dist10 = ((p - m10) / m10) * 100;
  let kind = "";
  let line = 0;
  if (l !== null && l <= m10) {
    kind = "pullback";
    line = 10;
  } else if (l !== null && l <= m5) {
    kind = "pullback";
    line = 5;
  } else {
    const near5 = dist5 <= MA_NEAR_MAX_PCT;
    const near10 = dist10 <= MA_NEAR_MAX_PCT;
    if (near5 || near10) {
      kind = "near";
      line = near5 && near10 ? (dist5 <= dist10 ? 5 : 10) : near5 ? 5 : 10;
    }
  }
  return {
    aboveBoth: true,
    kind,
    line,
    label: kind ? `${kind === "pullback" ? "回踩" : "贴近"}${line}日` : "",
    ma5: m5,
    ma10: m10,
    low: l,
    dist5,
    dist10,
  };
}

/** 归一化单行问财结果（代码/名称/一级行业/行情与本地技术信号） */
export function normalizeMomentumRow(row) {
  const code = cleanCode(row);
  if (!code) return null;
  const rawIndustry = String(
    row?.["所属同花顺一级行业"] ?? row?.["所属同花顺行业"] ?? row?.industry ?? ""
  ).trim();
  const industry = (rawIndustry.includes("-") ? rawIndustry.split("-")[0] : rawIndustry) || UNKNOWN_INDUSTRY;
  const price = finiteOrNull(row?.["最新价"] ?? row?.price);
  const changePct = finiteOrNull(row?.["最新涨跌幅"] ?? row?.changePct);
  const ma5Daily = datedValues(row, "5日均线");
  const ma10Daily = datedValues(row, "10日均线");
  const ma5 = finiteOrNull(row?.ma5 ?? ma5Daily.latest);
  const ma10 = finiteOrNull(row?.ma10 ?? ma10Daily.latest);
  const prevMa5 = finiteOrNull(row?.prevMa5 ?? ma5Daily.prev);
  const prevMa10 = finiteOrNull(row?.prevMa10 ?? ma10Daily.prev);
  const low = finiteOrNull(row?.low ?? pickColumn(row, "最低价"));
  const volumeRatio = finiteOrNull(row?.volumeRatio ?? pickColumn(row, "量比"));
  const turnover = finiteOrNull(row?.turnover ?? pickColumn(row, "换手率"));
  const floatMarketCap = finiteOrNull(
    row?.floatMarketCap ??
      pickColumn(row, "a股市值(不含限售股)") ??
      pickColumn(row, "流通市值")
  );
  const k = datedValues(row, "kdj(k值)");
  const d = datedValues(row, "kdj(d值)");
  const diff = datedValues(row, "macd(diff值)");
  const dea = datedValues(row, "macd(dea值)");
  const rsi = datedValues(row, "rsi(rsi6值)");

  const maSignal = analyzeMaSignal({ price, ma5, ma10, low });
  const shrinkPullback = Boolean(
    maSignal?.kind === "pullback" && volumeRatio !== null && volumeRatio < VOLUME_SHRINK_MAX_RATIO
  );
  const volumeBreakout = Boolean(
    maSignal?.aboveBoth &&
      volumeRatio !== null &&
      volumeRatio >= VOLUME_BREAKOUT_MIN_RATIO &&
      changePct !== null &&
      changePct > 0
  );
  const volumeActive = Boolean(
    volumeRatio !== null &&
      turnover !== null &&
      volumeRatio >= 1 &&
      turnover >= TURNOVER_MIN_PCT &&
      turnover <= TURNOVER_MAX_PCT
  );

  return {
    code,
    name: String(row?.["股票简称"] ?? row?.name ?? "").trim() || code,
    industry,
    price,
    changePct,
    ma5,
    ma10,
    prevMa5,
    prevMa10,
    volumeRatio,
    turnover,
    floatMarketCap,
    maSignal,
    shrinkPullback,
    volumeBreakout,
    volumeActive,
    maCrossSignal: analyzeMaCross({ ma5, ma10, prevMa5, prevMa10 }),
    kdjSignal: analyzeKdjCross({ k: k.latest, d: d.latest, prevK: k.prev, prevD: d.prev }),
    macdSignal: analyzeMacdCross({
      diff: diff.latest,
      dea: dea.latest,
      prevDiff: diff.prev,
      prevDea: dea.prev,
    }),
    rsiSignal: analyzeRsiRebound({ rsi: rsi.latest, prevRsi: rsi.prev }),
  };
}

function mergeRawRow(target, source) {
  for (const [key, value] of Object.entries(source || {})) {
    if (value === null || value === undefined || value === "") continue;
    if (target[key] === undefined || target[key] === null || target[key] === "") target[key] = value;
  }
}

/** 多个条件结果按股票代码求交集（合并各条件附带列后统一计算信号，按代码升序） */
export function intersectMomentumResults(rowLists) {
  const maps = (rowLists || []).map((rows) => {
    const map = new Map();
    for (const raw of rows || []) {
      const code = cleanCode(raw);
      if (!code) continue;
      if (!map.has(code)) map.set(code, { ...raw });
      else mergeRawRow(map.get(code), raw);
    }
    return map;
  });
  if (!maps.length) return [];
  const [first, ...rest] = maps;
  const out = [];
  for (const [code, raw] of first) {
    if (!rest.every((m) => m.has(code))) continue;
    const merged = { ...raw };
    for (const m of rest) mergeRawRow(merged, m.get(code));
    const row = normalizeMomentumRow(merged);
    if (row) out.push(row);
  }
  out.sort((a, b) => a.code.localeCompare(b.code));
  return out;
}

/** 取历史表中指定快照日的成分股（回看历史日期用） */
export function historySnapshot(historyRows, date) {
  if (!date) return { date: "", rows: [] };
  const rows = [];
  for (const row of historyRows || []) {
    if (row?.date !== date || !row.code) continue;
    rows.push({
      code: String(row.code),
      name: row.name || String(row.code),
      industry: row.industry || UNKNOWN_INDUSTRY,
      price: null,
      changePct: null,
    });
  }
  rows.sort((a, b) => a.code.localeCompare(b.code));
  return { date, rows };
}

/** 取历史表中最新一个快照日的成分股（无最新实时数据时展示用） */
export function latestHistorySnapshot(historyRows) {
  let date = "";
  for (const row of historyRows || []) {
    if (row?.date && row.date > date) date = row.date;
  }
  return historySnapshot(historyRows, date);
}

/**
 * 结合本地历史快照计算：新进/退出、连续在榜天数、行业分布及昨日变化
 *
 * @param {Array} todayRows 当前交易日成分股（normalizeMomentumRow 结构）
 * @param {Array} historyRows 本地库 {date, code, name, industry} 行
 * @param {string} snapshotDate 当前交易日期 YYYY-MM-DD
 */
export function analyzeMomentumHistory(todayRows, historyRows, snapshotDate = "") {
  const byDate = new Map();
  for (const r of historyRows || []) {
    if (!r?.date || !r?.code) continue;
    if (!byDate.has(r.date)) byDate.set(r.date, new Map());
    byDate.get(r.date).set(String(r.code), r);
  }

  const todayMap = new Map();
  for (const raw of todayRows || []) {
    const row = raw?.code ? raw : normalizeMomentumRow(raw);
    if (row && !todayMap.has(row.code)) {
      todayMap.set(row.code, { ...row, industry: row.industry || UNKNOWN_INDUSTRY });
    }
  }

  const todayDate = snapshotDate || [...byDate.keys()].sort().pop() || "";
  if (todayDate && todayMap.size) byDate.set(todayDate, todayMap);

  const allDates = [...byDate.keys()].sort();
  const todayIndex = todayDate ? allDates.indexOf(todayDate) : allDates.length - 1;
  // 回看历史日期时只分析到该日及之前，避免未来快照影响连榜/趋势
  const dates = todayIndex >= 0 ? allDates.slice(0, todayIndex + 1) : allDates;
  const prevDate = todayIndex > 0 ? allDates[todayIndex - 1] : "";
  const prevMap = prevDate ? byDate.get(prevDate) || new Map() : new Map();

  function streakEndingAt(code, endIndex) {
    let days = 0;
    for (let i = endIndex; i >= 0; i--) {
      const m = byDate.get(dates[i]);
      if (m && m.has(code)) days++;
      else break;
    }
    return days;
  }

  const stocks = [...todayMap.values()].map((row) => ({
    ...row,
    isNew: Boolean(prevDate) && !prevMap.has(row.code),
    inDays: Math.max(1, streakEndingAt(row.code, todayIndex)),
  }));
  stocks.sort((a, b) => a.code.localeCompare(b.code));

  const exitedStocks = [];
  if (prevDate) {
    const todayCodes = new Set(todayMap.keys());
    for (const [code, row] of prevMap) {
      if (todayCodes.has(code)) continue;
      exitedStocks.push({
        code,
        name: row.name || code,
        industry: row.industry || UNKNOWN_INDUSTRY,
        price: null,
        changePct: null,
        isNew: false,
        inDays: streakEndingAt(code, todayIndex - 1),
        exited: true,
      });
    }
    exitedStocks.sort((a, b) => a.code.localeCompare(b.code));
  }

  const statMap = new Map();
  const ensureStat = (industry) => {
    const key = industry || UNKNOWN_INDUSTRY;
    if (!statMap.has(key)) {
      statMap.set(key, {
        industry: key,
        todayCount: 0,
        prevCount: 0,
        newCount: 0,
        exitCount: 0,
      });
    }
    return statMap.get(key);
  };
  for (const row of stocks) {
    const s = ensureStat(row.industry);
    s.todayCount += 1;
    if (prevDate && !prevMap.has(row.code)) s.newCount += 1;
  }
  if (prevDate) {
    for (const [code, row] of prevMap) {
      const s = ensureStat(row.industry);
      s.prevCount += 1;
      if (!todayMap.has(code)) s.exitCount += 1;
    }
  }

  const industryCountsByDate = new Map();
  for (const date of dates) {
    const counts = new Map();
    const rows = byDate.get(date);
    if (rows) {
      for (const row of rows.values()) {
        const key = row.industry || UNKNOWN_INDUSTRY;
        counts.set(key, (counts.get(key) || 0) + 1);
      }
    }
    industryCountsByDate.set(date, counts);
  }

  const industryStats = [...statMap.values()]
    .map((s) => {
      const counts = dates.map((date) => industryCountsByDate.get(date)?.get(s.industry) || 0);
      let streakDays = 0;
      if (prevDate && counts.length >= 2) {
        const last = counts.length - 1;
        const sign = Math.sign(counts[last] - counts[last - 1]);
        if (sign !== 0) {
          let i = last;
          while (i > 0 && Math.sign(counts[i] - counts[i - 1]) === sign) {
            streakDays += sign;
            i -= 1;
          }
        }
      }
      return {
        ...s,
        delta: prevDate ? s.todayCount - s.prevCount : null,
        streakDays,
        trend5: counts.slice(-5),
        trend10: counts.slice(-10),
      };
    })
    .sort(
      (a, b) =>
        b.todayCount - a.todayCount ||
        (b.delta ?? 0) - (a.delta ?? 0) ||
        a.industry.localeCompare(b.industry, "zh-CN")
    );

  const total = stocks.length;
  const top1 = industryStats[0];
  const top3Count = industryStats.slice(0, 3).reduce((sum, s) => sum + s.todayCount, 0);
  const concentration = {
    topIndustry: top1?.todayCount ? top1.industry : "",
    top1Pct: total && top1?.todayCount ? Math.round((top1.todayCount / total) * 100) : 0,
    top3Pct: total ? Math.round((top3Count / total) * 100) : 0,
  };

  const historyCounts = allDates.map((date) => ({
    date,
    count: byDate.get(date)?.size || 0,
  }));

  return {
    latestDate: todayDate,
    prevDate,
    hasPrev: Boolean(prevDate),
    todayCount: stocks.length,
    newCount: stocks.filter((s) => s.isNew).length,
    exitCount: exitedStocks.length,
    industryStats,
    concentration,
    stocks,
    exitedStocks,
    historyCounts,
    historyDays: allDates.length,
  };
}

function promptNum(v, digits = 2) {
  if (v === null || v === undefined || v === "") return "--";
  const n = Number(v);
  return Number.isFinite(n) ? n.toFixed(digits) : "--";
}

function promptCap(v) {
  if (v === null || v === undefined || v === "") return "--";
  const n = Number(v);
  return Number.isFinite(n) ? (n / 1e8).toFixed(1) : "--";
}

function promptCell(v) {
  return String(v ?? "--").replace(/[\r\n]+/g, " ").replace(/\|/g, "/");
}

function momentumSignalLabels(s) {
  const labels = [];
  if (s.maSignal?.label) labels.push(s.maSignal.label);
  if (s.shrinkPullback) labels.push("缩量回踩");
  if (s.volumeBreakout) labels.push("放量突破");
  if (s.kdjSignal?.goldenCross) labels.push("KDJ金叉");
  if (s.macdSignal?.goldenCross) {
    labels.push(s.macdSignal.waterAbove ? "MACD水上金叉" : "MACD金叉");
  }
  if (s.maCrossSignal?.goldenCross) labels.push("MA5/10金叉");
  if (s.rsiSignal?.rebound) labels.push("RSI6回升");
  return labels;
}

/**
 * 生成多周期动量池的 AI 选股注入文本：把当前候选股、技术信号与行业分布一并交给全局 AI。
 * 缺失字段统一写 --，由提示词约束 AI 不得编造。
 */
export function buildMomentumAiPrompt({
  date = "",
  prevDate = "",
  poolTotal = 0,
  stocks = [],
  industryStats = [],
  concentration = null,
  filters = "",
} = {}) {
  const list = Array.isArray(stocks) ? stocks : [];
  const total = Number.isFinite(Number(poolTotal)) && Number(poolTotal) > 0 ? Number(poolTotal) : list.length;
  const filterLine = filters
    ? `当前筛选：${filters}；候选 ${list.length} 只（全池 ${total} 只）。`
    : `候选共 ${list.length} 只（全池 ${total} 只）。`;
  const industryLines = (Array.isArray(industryStats) ? industryStats : []).map((it) => {
    const delta = it.delta == null ? "--" : it.delta > 0 ? `+${it.delta}` : String(it.delta);
    const streak =
      it.streakDays > 0 ? `连增${it.streakDays}日` : it.streakDays < 0 ? `连减${-it.streakDays}日` : "持平";
    return [
      promptCell(it.industry),
      it.todayCount ?? 0,
      it.prevCount ?? 0,
      delta,
      it.newCount ?? 0,
      it.exitCount ?? 0,
      streak,
      (it.trend5 || []).join("→") || "--",
      (it.trend10 || []).join("→") || "--",
    ].join(" | ");
  });
  const stockLines = list.map((s) => {
    const ma = `${promptNum(s.ma5)}/${promptNum(s.ma10)}(${promptNum(s.prevMa5)}/${promptNum(s.prevMa10)})`;
    const kdj = s.kdjSignal
      ? `${promptNum(s.kdjSignal.k, 1)}/${promptNum(s.kdjSignal.d, 1)}(${promptNum(s.kdjSignal.prevK, 1)}/${promptNum(s.kdjSignal.prevD, 1)})`
      : "--";
    const macd = s.macdSignal
      ? `${promptNum(s.macdSignal.diff, 3)}/${promptNum(s.macdSignal.dea, 3)}(${promptNum(s.macdSignal.prevDiff, 3)}/${promptNum(s.macdSignal.prevDea, 3)})`
      : "--";
    const rsi = s.rsiSignal ? `${promptNum(s.rsiSignal.rsi, 1)}(${promptNum(s.rsiSignal.prevRsi, 1)})` : "--";
    const status = s.exited ? "退出" : s.isNew ? "新进" : "在榜";
    return [
      promptCell(s.code),
      promptCell(s.name),
      promptCell(s.industry),
      promptCap(s.floatMarketCap),
      s.inDays ?? "--",
      status,
      promptNum(s.price),
      promptNum(s.changePct),
      promptNum(s.volumeRatio),
      promptNum(s.turnover),
      ma,
      kdj,
      macd,
      rsi,
      momentumSignalLabels(s).join("/") || "--",
    ].join(" | ");
  });
  const conc = concentration
    ? `前3行业占比 ${concentration.top3Pct ?? 0}%，最大行业 ${promptCell(concentration.topIndustry || "--")} ${concentration.top1Pct ?? 0}%。`
    : "无集中度数据。";

  return (
    `[多周期动量池注入] 快照日期：${date || "--"}${prevDate ? `，对比上一快照：${prevDate}` : "（无上一快照）"}。\n` +
    `成分股为过去 250 / 120 / 50 日涨幅均排名前 10% 的交集；${filterLine}\n` +
    `口径：行情、流通市值、量比、换手率与指标原值来自问财字段，技术信号由本地按当日/昨日值计算；缺失字段显示 --，不得编造。\n\n` +
    `## 行业分布（全池）\n` +
    `行业 | 今日 | 昨日 | 较昨日 | 新进 | 退出 | 连续变化 | 近5日 | 近10日\n` +
    `--- | --- | --- | --- | --- | --- | --- | --- | ---\n` +
    `${industryLines.join("\n") || "-- | -- | -- | -- | -- | -- | -- | -- | --"}\n` +
    `${conc}\n\n` +
    `## 候选股（${list.length} 只）\n` +
    `代码 | 名称 | 行业 | 流通市值(亿) | 连榜(天) | 状态 | 最新价 | 涨跌幅% | 量比 | 换手率% | MA5/MA10(昨MA5/昨MA10) | KDJ K/D(昨K/昨D) | MACD DIF/DEA(昨DIF/昨DEA) | RSI6(昨RSI6) | 技术信号\n` +
    `--- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | ---\n` +
    `${stockLines.join("\n")}\n\n` +
    `请基于以上真实数据，从候选股中选出 **5 只**（按优先级从高到低排序；若候选不足 5 只或数据不足以判断，说明原因，不要硬凑）：\n` +
    `1. **选股目标偏向短期（约 1~5 个交易日）弹性**：优先量价配合（放量突破、缩量回踩、量比/换手活跃）、技术金叉或低位回升、行业较昨日走强/新进、流通市值适中或偏小、价格对均线反应敏感的标的；回避换手过低、量能萎缩、走势呆滞或仅靠高位连榜但缺少短线催化与弹性的票；\n` +
    `2. 综合行业分布变化（较昨日增减、连续增减、新进/退出、集中度）、个股连续在榜天数、量比/换手率、流通市值以及技术信号（回踩/贴近、缩量回踩、放量突破、KDJ/MACD/MA 金叉、RSI6 回升）筛选；\n` +
    `3. 每只给出入选理由、弹性来源（流通市值/换手/量比/技术形态）、短期周期与主要风险，只能引用上表或工具返回的真实数值，不得编造行情、指标、消息或题材；\n` +
    `4. 最终调用 render_stock_picks 把选出的 5 只渲染成卡片（code/name 必填；price/changePct 只能取表中值，缺失就不填；reason 写明短期弹性逻辑与风险）；\n` +
    `5. 如需复核最新行情、资金或 K 线，可调用 get_stock_quote / get_stock_money_flow / get_stock_kline，以工具真实返回为准；若当前为历史快照导致行情/技术字段缺失，请明确说明并只基于已有字段判断。`
  );
}
