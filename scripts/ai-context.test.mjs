/**
 * AI 上下文预算 + 提示词布局单测。
 *
 * 为什么值得锁：
 *  - truncateToolResult 曾直接 slice 字符串，会把 JSON 从中间切断，模型看到残缺数据
 *    仍当完整引用；这里锁住「能解析就结构化截断并标 truncated」；
 *  - 提示词模板必须「静态在前、动态在后」，否则每次请求 system 前缀都变，
 *    DeepSeek 自动前缀缓存全部失效（静态 6k 字 skill 说明每轮按全价重算）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  trimMessagesToBudget,
  truncateToolResult,
  stubOldToolResults,
  STUB_TOOL_CONTENT,
  CONTEXT_CHAR_BUDGET,
  OMIT_MARK,
} from "../src/utils/aiContextBudget.js";

test("trimMessagesToBudget：从最新往前保留，至少留最后一条", () => {
  const msgs = [
    { role: "user", content: "a".repeat(50) },
    { role: "assistant", content: "b".repeat(50) },
    { role: "user", content: "c".repeat(50) },
  ];
  assert.equal(trimMessagesToBudget(msgs, 120).length, 2);
  // 单条超预算时仍保留最后一条
  assert.equal(trimMessagesToBudget(msgs, 10).length, 1);
  assert.equal(trimMessagesToBudget(msgs, 10)[0].content, "c".repeat(50));
  assert.deepEqual(trimMessagesToBudget([], 100), []);
});

test("truncateToolResult：未超限原样返回", () => {
  assert.equal(truncateToolResult("get_stock_quote", '{"a":1}'), '{"a":1}');
});

test("truncateToolResult：JSON 数组按项截断并标 truncated，而非切坏 JSON", () => {
  const arr = Array.from({ length: 200 }, (_, i) => ({ i, v: "x".repeat(20) }));
  const out = truncateToolResult("get_stock_quote", JSON.stringify(arr), 500);
  assert.ok(out.length <= 500);
  const parsed = JSON.parse(out); // 仍是合法 JSON
  assert.equal(parsed.truncated, true);
  assert.equal(parsed.total, 200);
  assert.equal(parsed.items.length, parsed.shown);
  assert.ok(parsed.items.length > 0 && parsed.items.length < 200);
  assert.deepEqual(parsed.items[0], arr[0]);
});

test("truncateToolResult：对象取最长数组字段截断，其余字段保留", () => {
  const obj = {
    code: "600519",
    bars: Array.from({ length: 100 }, (_, i) => ({ date: `2026-01-${String(i).padStart(2, "0")}`, close: i })),
  };
  const out = truncateToolResult("get_stock_kline", JSON.stringify(obj), 400);
  const parsed = JSON.parse(out);
  assert.equal(parsed.code, "600519");
  assert.equal(parsed.truncated, true);
  assert.equal(parsed.total, 100);
  assert.ok(parsed.bars.length < 100);
  assert.ok(out.length <= 400 || parsed.bars.length === 0);
});

test("truncateToolResult：非 JSON 退回字符串截断并带省略标记", () => {
  const text = "# 标题\n" + "内容".repeat(2000);
  const out = truncateToolResult("web_search", text, 100);
  assert.ok(out.endsWith(OMIT_MARK));
  assert.ok(out.length <= 100 + OMIT_MARK.length);
});

test("stubOldToolResults：超预算从最旧 tool 消息开始占位，不动 user/assistant", () => {
  const list = [
    { role: "system", content: "s" },
    { role: "user", content: "u" },
    { role: "tool", content: "t".repeat(100) },
    { role: "tool", content: "t".repeat(100) },
  ];
  stubOldToolResults(list, 150);
  assert.equal(list[0].content, "s");
  assert.equal(list[1].content, "u");
  assert.equal(list[2].content, STUB_TOOL_CONTENT);
  assert.equal(list[3].content, "t".repeat(100));
  // 预算足够时不动
  const ok = [{ role: "tool", content: "x" }];
  stubOldToolResults(ok, CONTEXT_CHAR_BUDGET);
  assert.equal(ok[0].content, "x");
});

test("system-prompt.md：静态占位符全部排在动态占位符之前（前缀缓存）", () => {
  const md = readFileSync(new URL("../src/prompts/system-prompt.md", import.meta.url), "utf8");
  const idx = (p) => {
    const i = md.indexOf(p);
    assert.notEqual(i, -1, `缺少占位符 ${p}`);
    return i;
  };
  const lastStatic = Math.max(idx("{{SEARCH_POLICY}}"), idx("{{SKILL_PROMPTS}}"), idx("{{MARKET_RULES}}"));
  const firstDynamic = Math.min(idx("{{BEIJING_TIME}}"), idx("{{STOCK_CONTEXT}}"), idx("{{PRELOAD_SECTION}}"));
  assert.ok(lastStatic < firstDynamic, "动态内容必须排在静态内容之后，否则提示词前缀缓存失效");
});
