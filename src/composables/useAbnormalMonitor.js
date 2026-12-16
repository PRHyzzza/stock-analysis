/**
 * 同花顺异动监控列表（全市场一次拉取，按代码建索引）。
 * 模块级共享状态：StockDetail / StockList 共用同一份 Map，10 分钟内不重复请求。
 */
import { ref } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { getFuyaoKey } from "../utils/fuyao.js";

const TTL_MS = 10 * 60 * 1000;
const abnormalMap = ref(new Map());
let loadedAt = 0;
let inflight = null;

async function ensureAbnormalMonitor(force = false) {
  const key = getFuyaoKey();
  if (!key) return;
  if (!force && abnormalMap.value.size && Date.now() - loadedAt < TTL_MS) return;
  if (inflight) return inflight;
  inflight = invoke("get_abnormal_monitor", { apiKey: key })
    .then((list) => {
      const m = new Map();
      for (const it of Array.isArray(list) ? list : []) {
        if (it?.code) {
          m.set(it.code, {
            label: it.label || "异动监控",
            startDate: it.startDate || "",
            endDate: it.endDate || "",
          });
        }
      }
      abnormalMap.value = m;
      loadedAt = Date.now();
    })
    .catch(() => {
      // 失败静默：异动监控只是附加提示，不阻塞主界面
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

export function useAbnormalMonitor() {
  return { abnormalMap, ensureAbnormalMonitor };
}
