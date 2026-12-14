/**
 * useMarketSentiment — 当日市场情绪（单例）
 *
 * 数据来自 `get_market_sentiment`（同花顺：涨停统计 + 涨停池题材 + 跌停池），
 * 口径由 `utils/marketSentiment.js::sentimentOf` 解释；本文件只负责取数与缓存。
 *
 * 共享原因：模拟盘打分与情绪面板必须看到同一份快照，两处各拉一次会出现
 * 「同一时刻两个情绪分」且多打一遍接口。
 *
 * 缓存：同一交易日 + 5 分钟；无 Key 时不请求，`sentimentInfo.available=false`。
 */
import { ref, computed } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { getFuyaoKey } from "../utils/fuyao.js";
import { getToday } from "../utils/marketTime.js";
import { sentimentOf } from "../utils/marketSentiment.js";

const CACHE_MS = 5 * 60 * 1000;

/** 单例 */
let _instance = null;

export function useMarketSentiment() {
  if (_instance) return _instance;

  const sentiment = ref(null);
  const sentimentInfo = computed(() => sentimentOf(sentiment.value));
  const sentimentError = ref("");
  const sentimentLoading = ref(false);
  let date = "";
  let fetchedAt = 0;

  /** 取当日情绪（同一交易日 5 分钟内复用；失败清空旧数据，避免拿前一天的情绪打分） */
  async function loadSentiment(force = false) {
    const key = getFuyaoKey();
    if (!key) {
      sentiment.value = null;
      date = "";
      sentimentError.value = "未配置同花顺 API Key，情绪数据不可用";
      return sentimentInfo.value;
    }
    const today = getToday();
    const fresh =
      !force && date === today && !!sentiment.value && Date.now() - fetchedAt < CACHE_MS;
    if (fresh) return sentimentInfo.value;
    if (sentimentLoading.value) return sentimentInfo.value;
    sentimentLoading.value = true;
    try {
      const data = await invoke("get_market_sentiment", { date: today, apiKey: key });
      sentiment.value = data || null;
      date = data ? today : "";
      fetchedAt = Date.now();
      sentimentError.value = data ? "" : "情绪接口返回空数据";
    } catch (e) {
      sentiment.value = null;
      date = "";
      sentimentError.value = String(e?.message || e);
    } finally {
      sentimentLoading.value = false;
    }
    return sentimentInfo.value;
  }

  _instance = {
    sentiment,
    sentimentInfo,
    sentimentError,
    sentimentLoading,
    loadSentiment,
  };
  return _instance;
}