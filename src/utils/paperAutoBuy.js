/**
 * paperAutoBuy — 模拟盘自动买入的选股与计划（**纯函数**，无 Vue / 无 Tauri / 无网络）
 *
 * 分工：
 *   - `scoreGroupCandidates` 只负责把候选池按组策略打分并排序（调 paperScore / hotSelect）。
 *   - `planAutoBuys` 只负责把「已打分候选」按组预算与风控折算成买单，
 *     逐笔复用 `paperEngine.previewOrder` / `applyOrder` 的成交口径（涨跌停/停牌/T+1/费用）。
 *   - I/O（拉行情、拉日 K、落 localStore）一律在 `usePaperAccount.js`，本文件不碰。
 *
 * 铁律：
 *   - 计划器绝不修改入参 group，返回的 `account` 是新对象；以返回账户再跑一次必须 0 买入（幂等）。
 *   - 缺价/缺量/涨停/停牌/资金不足一律记为 skipped，绝不假装成交。
 *   - 阈值与仓位口径只走 `paperGroups.strategyThresholds`，不在此另立一套。
 */
import { MIN_SCORE_BARS, scoreBars } from "./paperScore.js";
import { scoreHotCandidate } from "./hotSelect.js";
import { applyOrder, floorLot, previewOrder, sellableShares } from "./paperEngine.js";
import { normalizeStrategy, strategyThresholds } from "./paperGroups.js";

function nz(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function round2(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

function quotePrice(quote) {
  const p = Number(quote?.price);
  return Number.isFinite(p) && p > 0 ? p : null;
}

/** 账户此刻的权益：现金 + 持仓按实时价（缺价退成本价并标记） */
function equityOf(acct, quotesByCode) {
  let mv = 0;
  const missing = [];
  for (const p of acct?.positions || []) {
    const px = quotePrice(quotesByCode?.[p.code]) ?? (nz(p.costPrice) > 0 ? nz(p.costPrice) : null);
    if (px == null) missing.push(p.code);
    mv += nz(px) * nz(p.shares);
  }
  return { equity: round2(nz(acct?.cash) + mv), missing };
}

/**
 * 候选池打分（纯计算）
 *
 * @param {{
 *   strategy: object,
 *   codes: string[],
 *   namesByCode?: Object<string,string>,
 *   barsByCode?: Object<string,Array>,
 *   quotesByCode?: Object<string,object>,
 *   hotByCode?: Object<string,object>,
 *   moneyByCode?: Object<string,object>,
 *   intradayByCode?: Object<string,object>,
 *   context?: { regimeFactor?:number, sectorBoostByCode?:Object<string,number>, benchRet20Pct?:number|null, sentimentLabel?:string },
 * }} input
 * @returns {{
 *   type: "score"|"hotSelect",
 *   candidates: Array,
 *   skipped: Array<{code:string,name:string,reason:string}>,
 *   missing: Object<string,string[]>,
 * }}
 */
export function scoreGroupCandidates(input = {}) {
  const strategy = normalizeStrategy(input.strategy);
  const codes = (Array.isArray(input.codes) ? input.codes : [])
    .map((c) => String(c ?? "").trim())
    .filter((c) => /^\d{6}$/.test(c));
  const names = input.namesByCode || {};
  const barsMap = input.barsByCode || {};
  const quotesMap = input.quotesByCode || {};
  const hotMap = input.hotByCode || {};
  const moneyMap = input.moneyByCode || {};
  const intradayMap = input.intradayByCode || {};
  const ctx = input.context || {};
  const sectorBoostByCode = ctx.sectorBoostByCode || {};
  const regimeFactor = nz(ctx.regimeFactor, 1);
  const benchRet20Pct = Number.isFinite(Number(ctx.benchRet20Pct)) ? Number(ctx.benchRet20Pct) : null;
  const type = strategy.type;
  const candidates = [];
  const skipped = [];
  const missing = {};

  for (const code of codes) {
    const name = String(names[code] ?? "");
    const bars = Array.isArray(barsMap[code]) ? barsMap[code] : [];
    if (type === "hotSelect") {
      const res = scoreHotCandidate({
        code,
        name,
        hot: hotMap[code] || null,
        quote: quotesMap[code] || null,
        bars,
        money: moneyMap[code] || null,
        intraday: intradayMap[code] || null,
        context: {
          sectorBoost: nz(sectorBoostByCode[code], 0),
          sentimentFactor: regimeFactor,
        },
        config: strategy.hotConfig,
      });
      if (Array.isArray(res.missing) && res.missing.length) missing[code] = [...res.missing];
      if (!res.enough) {
        skipped.push({ code, name, reason: res.missing?.[0] || `日K不足 ${strategy.hotConfig.minBars} 根` });
        continue;
      }
      if (res.rejected) {
        skipped.push({ code, name, reason: String(res.rejected) });
        continue;
      }
      if (!Array.isArray(res.reasons) || !res.reasons.length) {
        skipped.push({ code, name, reason: "无任何命中因子" });
        continue;
      }
      candidates.push({
        code,
        name,
        score: round2(res.score),
        rawScore: round2(res.baseScore),
        parts: res.parts || [],
        missing: res.missing || [],
        metrics: res.metrics || null,
        asOf: bars[bars.length - 1]?.date || null,
        source: "hotSelect",
      });
      continue;
    }

    // 6 因子参考分
    if (bars.length < MIN_SCORE_BARS) {
      skipped.push({ code, name, reason: `日K仅 ${bars.length} 根（不足 ${MIN_SCORE_BARS} 根）` });
      continue;
    }
    const res = scoreBars(bars, code, {
      regimeFactor,
      sectorBoost: nz(sectorBoostByCode[code], 0),
      benchRet20Pct,
      sentimentLabel: ctx.sentimentLabel || "",
    });
    if (!res.enough) {
      skipped.push({ code, name, reason: `日K仅 ${res.bars} 根（不足 ${MIN_SCORE_BARS} 根）` });
      continue;
    }
    candidates.push({
      code,
      name,
      score: round2(res.score),
      rawScore: round2(res.rawScore),
      parts: res.parts || {},
      penalties: res.penalties || {},
      patternHits: res.patternHits || [],
      metrics: res.metrics || null,
      asOf: res.asOf || bars[bars.length - 1]?.date || null,
      source: "score",
    });
  }

  // 稳定排序：分数降序，同分按代码升序，便于复现与单测
  candidates.sort((a, b) => (b.score - a.score) || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
  return { type, candidates, skipped, missing };
}

/**
 * 自动买入计划（纯函数；不修改入参 group）
 *
 * @param {object} group 组账户（含 strategy/cash/positions/trades）
 * @param {{
 *   candidates: Array,
 *   quotesByCode?: Object<string,object>,
 *   date: string,
 *   time?: string,
 *   session?: "continuous"|"afterHours",
 *   strategy?: object|null,
 *   excludeCodes?: string[],
 * }} req
 * @returns {{
 *   ok: boolean, reason: string, account: object,
 *   buys: Array, skipped: Array<{code:string,name:string,reason:string}>,
 *   intake: { positionsBefore:number, positionsAfter:number, cashBefore:number, cashAfter:number,
 *             equityBefore:number, equityAfter:number, missingPrices:string[] },
 * }}
 */
export function planAutoBuys(group, req = {}) {
  const date = String(req.date ?? "");
  const time = String(req.time ?? "");
  const session = req.session === "afterHours" ? "afterHours" : "continuous";
  const quotes = req.quotesByCode || {};
  const strategy = normalizeStrategy(req.strategy || group?.strategy);
  const th = strategyThresholds(strategy);
  const candidates = (Array.isArray(req.candidates) ? req.candidates : [])
    .filter((c) => c && /^\d{6}$/.test(String(c.code ?? "")))
    .slice()
    .sort((a, b) => (nz(b.score) - nz(a.score)) || (String(a.code) < String(b.code) ? -1 : String(a.code) > String(b.code) ? 1 : 0));
  const excludeCodes = new Set(
    (Array.isArray(req.excludeCodes) ? req.excludeCodes : []).map((c) => String(c ?? "").trim()).filter(Boolean)
  );

  const fail = (reason) => ({
    ok: false,
    reason,
    account: group,
    buys: [],
    skipped: [],
    intake: {
      positionsBefore: group?.positions?.length || 0,
      positionsAfter: group?.positions?.length || 0,
      cashBefore: nz(group?.cash),
      cashAfter: nz(group?.cash),
      equityBefore: round2(nz(group?.cash)),
      equityAfter: round2(nz(group?.cash)),
      missingPrices: [],
    },
  });

  if (!date) return fail("缺少交易日期");
  if (!group || typeof group !== "object") return fail("账户无效");

  const buys = [];
  const skipped = [];
  const trades = Array.isArray(group.trades) ? group.trades : [];
  const positionsBefore = (group.positions || []).length;
  const cashBefore = nz(group.cash);
  const before = equityOf(group, quotes);
  let nextAcct = group;

  const boughtToday = trades.filter((t) => t?.side === "buy" && t.date === date);
  const codesBoughtToday = new Set(boughtToday.map((t) => String(t.code)));
  const maxBuys = Math.min(
    Math.max(0, th.maxPicks),
    Math.max(0, th.maxBuysPerDay - boughtToday.length)
  );
  if (maxBuys <= 0) {
    skipped.push({ code: "", name: "", reason: `今日自动买入已达上限（${th.maxBuysPerDay} 笔）` });
  }

  for (const candidate of candidates) {
    if (buys.length >= maxBuys) break;
    const code = String(candidate.code);
    const name = String(candidate.name ?? "");
    const price = quotePrice(quotes[code]);
    if (nz(candidate.score) < th.minScore) {
      skipped.push({ code, name, reason: `分数 ${round2(candidate.score)} 低于门槛 ${th.minScore}` });
      continue;
    }
    if (excludeCodes.has(code)) {
      skipped.push({ code, name, reason: "今日已自动卖出" });
      continue;
    }
    if (th.oncePerCodePerDay && codesBoughtToday.has(code)) {
      skipped.push({ code, name, reason: "今日已买过" });
      continue;
    }
    const existing = (nextAcct.positions || []).find((p) => p.code === code) || null;
    if (existing && !th.allowAddToExisting) {
      skipped.push({ code, name, reason: "已持仓且未开启加仓" });
      continue;
    }
    const heldCount = (nextAcct.positions || []).length;
    if (!existing && heldCount >= th.maxPositions) {
      skipped.push({ code, name, reason: `持仓数已满 ${th.maxPositions} 只` });
      continue;
    }
    if (price == null) {
      skipped.push({ code, name, reason: "无有效行情（停牌或未取到报价）" });
      continue;
    }
    const volume = quotes[code]?.volume;
    if (volume != null && Number.isFinite(Number(volume)) && Number(volume) <= 0) {
      skipped.push({ code, name, reason: "成交量为 0（疑似停牌）" });
      continue;
    }

    const { equity } = equityOf(nextAcct, quotes);
    const cashNow = nz(nextAcct.cash);
    const existingValue = existing ? nz(existing.shares) * price : 0;
    const reserve = Math.max(0, equity * (th.minCashReservePct / 100));
    const availableCash = Math.max(0, cashNow - reserve);

    let budget;
    if (th.mode === "cashPct") {
      budget = cashNow * (th.cashPct / 100);
    } else {
      budget = equity * (th.targetPct / 100) - existingValue;
    }
    // 单只上限：不超过权益占比；加仓时扣除已有市值
    budget = Math.min(budget, equity * (th.maxPositionPct / 100) - existingValue);
    budget = Math.min(budget, availableCash);
    if (!(budget > 0)) {
      skipped.push({ code, name, reason: "可用预算不足" });
      continue;
    }
    if (budget < th.minOrderAmount) {
      skipped.push({ code, name, reason: `预算 ${round2(budget)} 元低于单笔下限 ${th.minOrderAmount} 元` });
      continue;
    }
    const shares = floorLot(code, budget / price);
    if (shares <= 0) {
      skipped.push({ code, name, reason: "预算不足一个最小下单单位" });
      continue;
    }

    const quote = {
      price,
      prevClose: quotes[code]?.prevClose,
      high: quotes[code]?.high,
      low: quotes[code]?.low,
      volume,
    };
    const order = previewOrder(nextAcct, {
      side: "buy",
      code,
      name,
      quote,
      shares,
      date,
      session,
      meta: {
        source: "auto",
        groupId: group.id || "",
        score: round2(candidate.score),
        patterns: Array.isArray(candidate.patternHits) ? candidate.patternHits : [],
        at: time,
      },
    });
    if (!order.ok) {
      skipped.push({ code, name, reason: order.reason || "预校验未通过" });
      continue;
    }
    const res = applyOrder(nextAcct, order, { date, time });
    if (!res.account) {
      skipped.push({ code, name, reason: res.error || "成交失败" });
      continue;
    }
    nextAcct = res.account;
    codesBoughtToday.add(code);
    buys.push({
      code,
      name,
      score: round2(candidate.score),
      price: order.price,
      shares: order.shares,
      amount: order.amount,
      feeTotal: order.feeTotal,
      order,
      trade: res.trade,
    });
  }

  const after = equityOf(nextAcct, quotes);
  const ok = buys.length > 0;
  const reason = ok
    ? ""
    : candidates.length
      ? "没有满足条件的买入"
      : "池内无候选";
  return {
    ok,
    reason: ok ? "" : (skipped.find((s) => s.reason)?.reason || reason),
    account: nextAcct,
    buys,
    skipped,
    intake: {
      positionsBefore,
      positionsAfter: (nextAcct.positions || []).length,
      cashBefore,
      cashAfter: nz(nextAcct.cash),
      equityBefore: before.equity,
      equityAfter: after.equity,
      missingPrices: Array.from(new Set([...before.missing, ...after.missing])),
    },
  };
}

/** 卖出原因的中文标签（UI / lastResult 用） */
export const EXIT_REASON_LABELS = Object.freeze({
  stopLoss: "止损",
  takeProfit: "止盈",
  maxHold: "持有到期",
});

function daysHeld(from, to) {
  if (!from || !to) return null;
  const a = Date.parse(`${from}T00:00:00`);
  const b = Date.parse(`${to}T00:00:00`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.round((b - a) / 86400000));
}

/**
 * 自动卖出计划（纯函数；不修改入参 group）
 *
 * 规则优先级：止损 > 止盈 > 持有到期（同一持仓一日只卖一次）。
 * 只卖「可卖股数」（T+1 锁定部分跳过），成交口径与手动卖出完全一致。
 *
 * @param {object} group
 * @param {{
 *   quotesByCode?: Object<string,object>,
 *   date: string,
 *   time?: string,
 *   session?: "continuous"|"afterHours",
 *   strategy?: object|null,
 * }} req
 * @returns {{
 *   ok: boolean, reason: string, account: object,
 *   sells: Array, skipped: Array<{code:string,name:string,reason:string}>,
 *   intake: { positionsBefore:number, positionsAfter:number, cashBefore:number, cashAfter:number },
 * }}
 */
export function planAutoSells(group, req = {}) {
  const date = String(req.date ?? "");
  const time = String(req.time ?? "");
  const session = req.session === "afterHours" ? "afterHours" : "continuous";
  const quotes = req.quotesByCode || {};
  const strategy = normalizeStrategy(req.strategy || group?.strategy);
  const exit = strategy.exit;

  const fail = (reason) => ({
    ok: false,
    reason,
    account: group,
    sells: [],
    skipped: [],
    intake: {
      positionsBefore: group?.positions?.length || 0,
      positionsAfter: group?.positions?.length || 0,
      cashBefore: nz(group?.cash),
      cashAfter: nz(group?.cash),
    },
  });

  if (!date) return fail("缺少交易日期");
  if (!group || typeof group !== "object") return fail("账户无效");
  if (!exit.enabled) return fail("自动卖出未开启");
  if (!(exit.stopLossPct > 0) && !(exit.takeProfitPct > 0) && !(exit.maxHoldDays > 0)) {
    return fail("未设置卖出条件");
  }

  const sells = [];
  const skipped = [];
  const positionsBefore = (group.positions || []).length;
  const cashBefore = nz(group.cash);
  let nextAcct = group;

  for (const pos of Array.isArray(group.positions) ? group.positions : []) {
    const code = String(pos?.code ?? "");
    const name = String(pos?.name ?? "");
    if (!/^\d{6}$/.test(code)) continue;

    const price = quotePrice(quotes[code]);
    if (price == null) {
      skipped.push({ code, name, reason: "无有效行情（停牌或未取到报价）" });
      continue;
    }
    const volume = quotes[code]?.volume;
    if (volume != null && Number.isFinite(Number(volume)) && Number(volume) <= 0) {
      skipped.push({ code, name, reason: "成交量为 0（疑似停牌）" });
      continue;
    }

    const cost = nz(pos?.costPrice);
    const pnlPct = cost > 0 ? ((price - cost) / cost) * 100 : null;
    const held = daysHeld(String(pos?.openDate ?? ""), date);
    let reason = "";
    if (exit.stopLossPct > 0 && pnlPct != null && pnlPct <= -exit.stopLossPct) reason = "stopLoss";
    else if (exit.takeProfitPct > 0 && pnlPct != null && pnlPct >= exit.takeProfitPct) reason = "takeProfit";
    else if (exit.maxHoldDays > 0 && held != null && held >= exit.maxHoldDays) reason = "maxHold";
    if (!reason) continue;

    const shares = sellableShares(pos, date);
    if (shares <= 0) {
      skipped.push({ code, name, reason: "当日买入被 T+1 锁定，今日不可卖" });
      continue;
    }

    const quote = {
      price,
      prevClose: quotes[code]?.prevClose,
      high: quotes[code]?.high,
      low: quotes[code]?.low,
      volume,
    };
    const order = previewOrder(nextAcct, {
      side: "sell",
      code,
      name,
      quote,
      shares,
      date,
      session,
      meta: {
        source: "auto",
        groupId: group.id || "",
        exitReason: reason,
        pnlPct: pnlPct == null ? null : round2(pnlPct),
        holdDays: held,
        at: time,
      },
    });
    if (!order.ok) {
      skipped.push({ code, name, reason: order.reason || "预校验未通过" });
      continue;
    }
    // 卖出单的 meta 由计划器补上（previewOrder 的卖出分支默认不带 meta）
    order.meta = {
      source: "auto",
      groupId: group.id || "",
      exitReason: reason,
      pnlPct: pnlPct == null ? null : round2(pnlPct),
      holdDays: held,
      at: time,
    };
    const res = applyOrder(nextAcct, order, { date, time });
    if (!res.account) {
      skipped.push({ code, name, reason: res.error || "成交失败" });
      continue;
    }
    nextAcct = res.account;
    sells.push({
      code,
      name,
      reason,
      label: EXIT_REASON_LABELS[reason] || reason,
      price: order.price,
      shares: order.shares,
      amount: order.amount,
      feeTotal: order.feeTotal,
      pnlPct: pnlPct == null ? null : round2(pnlPct),
      holdDays: held,
      order,
      trade: res.trade,
    });
  }

  return {
    ok: sells.length > 0,
    reason: sells.length ? "" : (skipped[0]?.reason || "没有触发卖出条件"),
    account: nextAcct,
    sells,
    skipped,
    intake: {
      positionsBefore,
      positionsAfter: (nextAcct.positions || []).length,
      cashBefore,
      cashAfter: nz(nextAcct.cash),
    },
  };
}

/** 一轮自动卖出的一行摘要（UI / lastResult 用） */
export function summarizeAutoSells(result) {
  if (!result) return "";
  const sells = Array.isArray(result.sells) ? result.sells : [];
  if (!sells.length) return result.reason ? `未卖出：${result.reason}` : "未卖出";
  const counts = {};
  for (const s of sells) counts[s.label] = (counts[s.label] || 0) + 1;
  const desc = Object.entries(counts).map(([label, n]) => `${label} ${n}`).join("、");
  return `卖出 ${sells.length} 只（${desc}）`;
}

/** 一轮自动交易的摘要：卖出 + 买入 */
export function summarizeAutoRound(sellResult, buyResult) {
  const sells = Array.isArray(sellResult?.sells) ? sellResult.sells : [];
  const buys = Array.isArray(buyResult?.buys) ? buyResult.buys : [];
  if (!sells.length && !buys.length) {
    const reason = buyResult?.reason || sellResult?.reason || "";
    return reason ? `未交易：${reason}` : "未交易";
  }
  const parts = [];
  if (sells.length) {
    const counts = {};
    for (const s of sells) counts[s.label] = (counts[s.label] || 0) + 1;
    const desc = Object.entries(counts).map(([label, n]) => `${label} ${n}`).join("、");
    parts.push(`卖出 ${sells.length} 只（${desc}）`);
  }
  if (buys.length) parts.push(`买入 ${buys.length} 只（${buys.map((b) => b.code).join("、")}）`);
  return parts.join("；");
}

/** 一轮自动买入的一行摘要（UI / lastResult 用） */
export function summarizeAutoBuys(result) {
  if (!result) return "";
  const buys = Array.isArray(result.buys) ? result.buys : [];
  const skipped = Array.isArray(result.skipped) ? result.skipped : [];
  if (!buys.length) {
    return result.reason ? `未买入：${result.reason}` : "未买入";
  }
  const codes = buys.map((b) => b.code);
  const tail = skipped.length ? `，跳过 ${skipped.length} 只` : "";
  return `买入 ${buys.length} 只（${codes.join("、")}）${tail}`;
}