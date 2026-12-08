/**
 * 股票名称判定（纯函数）
 *
 * ST 只能从名称识别，代码无法区分；名称可能带 XD/XR/DR 除权前缀。
 * 只做「开头是 ST / *ST / S*ST / SST」的判定——A 股 ST 标记固定在名称开头，
 * 不用整串包含 "ST"（否则会误伤 "ST" 出现在中间的正常名称）。
 */
const ST_NAME_RE = /^\s*(?:XD|XR|DR)?\s*S?\*?ST/i;

/**
 * @param {string} name 股票名称
 * @returns {boolean} 是否 ST / *ST / S*ST / SST
 */
export function isSTName(name) {
  return ST_NAME_RE.test(String(name ?? "").trim());
}