/**
 * useIwencaiRobot 纯函数单测 —— 结果列清洗与代码解析。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  normalizeIwencaiResult,
  parseIwencaiCode,
} from "../src/composables/useIwencaiRobot.js";

test("normalizeIwencaiResult 过滤内部列并按 key 去重", () => {
  const result = {
    columns: [
      { key: "code", name: "code", type: "STR" },
      { key: "股票代码", name: "股票代码", type: "STR" },
      { key: "股票简称", name: "股票简称", type: "STR" },
      { key: "market_code", name: "market_code", type: "STR" },
      { key: "最新价", name: "最新价", type: "DOUBLE" },
      { key: "最新价", name: "最新价", type: "DOUBLE" },
    ],
    datas: [{ 股票代码: "600519.SH", 股票简称: "贵州茅台", 最新价: 1500 }],
  };
  const out = normalizeIwencaiResult(result);
  assert.deepEqual(
    out.columns.map((c) => c.key),
    ["股票代码", "股票简称", "最新价"]
  );
  assert.equal(out.rows.length, 1);
});

test("normalizeIwencaiResult 清洗表达式列名占位符并为同名多列附带日期", () => {
  const result = {
    columns: [
      {
        key: "{(}收盘价:不复权[20261216]{/}区间最低价:前复权[20251217-20261216]{)}",
        name: "{(}收盘价:不复权{/}区间最低价:前复权{)}",
        type: "DOUBLE",
      },
      { key: "涨停[20261216]", name: "涨停", type: "STR" },
      { key: "涨停[20261215]", name: "涨停", type: "STR" },
      { key: "最新价[20261216]", name: "最新价", type: "DOUBLE" },
    ],
    datas: [],
  };
  const out = normalizeIwencaiResult(result);
  assert.deepEqual(
    out.columns.map((c) => c.name),
    [
      "(收盘价:不复权/区间最低价:前复权)",
      "涨停 [20261216]",
      "涨停 [20261215]",
      "最新价",
    ]
  );
});

test("normalizeIwencaiResult 空结果安全返回", () => {
  assert.deepEqual(normalizeIwencaiResult(null), { columns: [], rows: [] });
  assert.deepEqual(normalizeIwencaiResult({ columns: [], datas: [] }), {
    columns: [],
    rows: [],
  });
});

test("parseIwencaiCode 支持问财带后缀代码与纯数字回退", () => {
  assert.deepEqual(parseIwencaiCode({ 股票代码: "301565.SZ" }), {
    code: "301565",
    market: "SZ",
  });
  assert.deepEqual(parseIwencaiCode({ code: "830799" }), {
    code: "830799",
    market: "BJ",
  });
  assert.equal(parseIwencaiCode({ 股票代码: "AAPL" }), null);
});
