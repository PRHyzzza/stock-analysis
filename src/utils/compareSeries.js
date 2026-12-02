/**
 * 跨市场走势对比的纯函数工具箱（「美元指数 vs 恒生指数」用）。
 *
 * 关键口径：
 *  - 两条序列来自不同市场、休市日不同，只按**共同交易日**对齐，不做插值造点；
 *  - 量级差得远（恒指 ~23000 vs 美元指数 ~120），对比用「重基 100」，即各自除以
 *    共同首日收盘再 ×100，两条线直接从 100 起算，涨跌幅与背离可读；
 *  - 相关性用**日收益率**（不是价格水平）的滚动 Pearson，避免趋势导致的伪相关。
 *
 * 这些函数都不碰 Vue / Tauri，纯输入输出，便于单测（scripts/compare-series.test.mjs）。
 */

/** 区间选项 → 往前推的月数（只做长区间：1/2/3/5/10 年） */
const RANGE_MONTHS = { "1y": 12, "2y": 24, "3y": 36, "5y": 60, "10y": 120 };

/** 本地日期格式化为 YYYY-MM-DD，禁用 toISOString（UTC 会错位一天，见 §7.13） */
export function formatLocalDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** 从某日往前推 n 个月，保持「日」尽量不变（跨月末自动落到合法日期） */
function subtractMonths(d, months) {
  const year = d.getFullYear();
  const month = d.getMonth();
  const day = d.getDate();
  // 目标月的 0 号 = 目标月最后一天，用来夹住「31 号往前一个月」这类溢出
  const targetLastDay = new Date(year, month - months + 1, 0).getDate();
  return new Date(year, month - months, Math.min(day, targetLastDay));
}

/**
 * 把区间枚举换算成后端要的 from/to（日期字符串）。
 * @param {string} range "1y" | "2y" | "3y" | "5y" | "10y"
 * @param {Date} [today] 便于测试注入；默认当前时间
 * @returns {{from:string,to:string}}
 */
export function rangeToParams(range, today = new Date()) {
  const key = RANGE_MONTHS[range] ? range : "1y";
  const months = RANGE_MONTHS[key];
  const fromDate = subtractMonths(today, months);
  // 两条序列同起始日多留 10 天缓冲，保证共同首日一定能对齐（多取会被交集裁掉）
  const bufFrom = new Date(fromDate.getTime() - 10 * 86400000);
  return {
    from: formatLocalDate(bufFrom),
    to: formatLocalDate(today),
  };
}

/**
 * 取两条 {date, close} 序列的共同交易日交集，按日期升序返回。
 * @param {Array<{date:string, close:number}>} left
 * @param {Array<{date:string, close:number}>} right
 * @returns {{dates:string[], left:Array, right:Array}}
 */
export function alignByDate(left, right) {
  const a = Array.isArray(left) ? left : [];
  const b = Array.isArray(right) ? right : [];
  const rightMap = new Map(b.map((p) => [p.date, p]));
  const dates = [];
  const outLeft = [];
  const outRight = [];
  for (const p of a) {
    const q = rightMap.get(p.date);
    if (q) {
      dates.push(p.date);
      outLeft.push(p);
      outRight.push(q);
    }
  }
  return { dates, left: outLeft, right: outRight };
}

/**
 * 重基 100：value_i = 100 × close_i / close_首日。
 * 首日收盘缺失/非正时返回空数组（不拿脏基数画图）。
 * @param {Array<{date:string, close:number}>} series 升序
 * @returns {Array<{date:string, value:number}>}
 */
export function rebaseTo100(series) {
  const arr = Array.isArray(series) ? series : [];
  if (arr.length === 0) return [];
  const base = Number(arr[0].close);
  if (!Number.isFinite(base) || base <= 0) return [];
  const out = [];
  for (const p of arr) {
    const c = Number(p.close);
    if (!Number.isFinite(c)) continue;
    out.push({ date: p.date, value: (100 * c) / base });
  }
  return out;
}

/**
 * 日收益率序列（简单收益率 close_i/close_{i-1} - 1），长度 = 输入 - 1。
 * @param {number[]} values
 * @returns {number[]}
 */
export function pctReturns(values) {
  const v = Array.isArray(values) ? values : [];
  const out = [];
  for (let i = 1; i < v.length; i++) {
    const prev = Number(v[i - 1]);
    const cur = Number(v[i]);
    if (Number.isFinite(prev) && prev !== 0 && Number.isFinite(cur)) {
      out.push(cur / prev - 1);
    } else {
      out.push(0);
    }
  }
  return out;
}

/** Pearson 相关系数；分母为 0 或长度不足返回 null */
function pearson(xs, ys) {
  const n = Math.min(xs.length, ys.length);
  if (n < 2) return null;
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < n; i++) {
    sx += xs[i];
    sy += ys[i];
  }
  const mx = sx / n;
  const my = sy / n;
  let cov = 0;
  let vx = 0;
  let vy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx;
    const dy = ys[i] - my;
    cov += dx * dy;
    vx += dx * dx;
    vy += dy * dy;
  }
  if (vx === 0 || vy === 0) return null;
  return cov / Math.sqrt(vx * vy);
}

/**
 * 滚动 Pearson 相关（对传入的两条等长数值序列，如日收益率）。
 * 返回与输入等长的数组，前 window-1 位为 null。
 * @param {number[]} xs
 * @param {number[]} ys
 * @param {number} window
 * @returns {Array<number|null>}
 */
export function rollingCorrelation(xs, ys, window = 60) {
  const n = Math.min(xs?.length ?? 0, ys?.length ?? 0);
  const w = Math.floor(window);
  const out = new Array(n).fill(null);
  if (!(w >= 2)) return out;
  for (let i = w - 1; i < n; i++) {
    out[i] = pearson(xs.slice(i - w + 1, i + 1), ys.slice(i - w + 1, i + 1));
  }
  return out;
}

/** 取滚动相关序列里最后一个非空值（最新相关系数） */
export function latestCorrelation(rolling) {
  if (!Array.isArray(rolling)) return null;
  for (let i = rolling.length - 1; i >= 0; i--) {
    if (rolling[i] != null) return rolling[i];
  }
  return null;
}
