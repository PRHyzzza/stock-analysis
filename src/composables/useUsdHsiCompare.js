import { ref } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { rangeToParams } from "../utils/compareSeries.js";

/**
 * 美元指数 vs 恒生指数 对比数据加载（弹窗用，打开时拉一次，不轮询）。
 *
 * 竞态：切区间会连续发请求，用 requestSeq 丢弃旧响应（§7.2）；
 * 刷新失败保留旧图并置 stale（§7.16），仅首次失败才显示错误态。
 */
export function useUsdHsiCompare() {
  /** 后端原始结构：{ hsi: [{date, close}], usd: [{date, close}], fetchedAt } */
  const data = ref(null);
  const loading = ref(false);
  const error = ref("");
  const stale = ref(false);
  const fetchedAt = ref(0);
  const range = ref("1y");
  let requestSeq = 0;

  async function load() {
    const seq = ++requestSeq;
    loading.value = true;
    error.value = "";
    const { from, to } = rangeToParams(range.value);
    try {
      const res = await invoke("get_usd_hsi_compare", { from, to });
      if (seq !== requestSeq) return; // 已被更晚的请求取代
      data.value = res;
      fetchedAt.value = res?.fetchedAt ?? Date.now();
      stale.value = false;
    } catch (e) {
      if (seq !== requestSeq) return;
      console.error("获取美元指数/恒生对比失败:", e);
      if (data.value) {
        stale.value = true; // 保留旧图，标注过期
      } else {
        error.value = String(e?.message ?? e);
      }
    } finally {
      if (seq === requestSeq) loading.value = false;
    }
  }

  /** 切换区间并重新拉取 */
  function setRange(r) {
    if (r === range.value) return;
    range.value = r;
    load();
  }

  return { data, loading, error, stale, fetchedAt, range, load, setRange };
}
