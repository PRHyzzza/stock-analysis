/**
 * useSectorBoard — 同花顺板块行情列表（单例）
 *
 * 数据来自 get_sector_board（指数目录 + 批量指数快照，30 秒缓存）；
 * 切换板块类别带请求序号防竞态，失败保留错误文案不阻塞界面。
 */
import { ref } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { getFuyaoKey } from "../utils/fuyao.js";

export const SECTOR_KINDS = [
  { key: "industry", label: "行业" },
  { key: "cn_concept", label: "概念" },
  { key: "region", label: "地域" },
  { key: "tszs", label: "特色" },
];

const CACHE_MS = 30 * 1000;
const cache = new Map();
let _instance = null;

export function useSectorBoard() {
  if (_instance) return _instance;

  const kind = ref("industry");
  const items = ref([]);
  const loading = ref(false);
  const error = ref("");
  let loadSeq = 0;

  async function load(force = false) {
    const key = getFuyaoKey();
    if (!key) {
      items.value = [];
      error.value = "未配置同花顺 API Key，板块行情不可用";
      return [];
    }
    const cached = cache.get(kind.value);
    if (!force && cached && Date.now() - cached.at < CACHE_MS) {
      items.value = cached.items;
      error.value = "";
      return cached.items;
    }
    const seq = ++loadSeq;
    loading.value = true;
    error.value = "";
    try {
      const data = await invoke("get_sector_board", { kind: kind.value, apiKey: key });
      if (seq !== loadSeq) return [];
      const arr = Array.isArray(data) ? data : [];
      items.value = arr;
      cache.set(kind.value, { at: Date.now(), items: arr });
      return arr;
    } catch (e) {
      if (seq !== loadSeq) return [];
      items.value = [];
      error.value = String(e?.message || e);
      return [];
    } finally {
      if (seq === loadSeq) loading.value = false;
    }
  }

  async function setKind(next) {
    if (kind.value === next) return;
    kind.value = next;
    items.value = [];
    error.value = "";
    await load();
  }

  _instance = { kind, items, loading, error, load, setKind };
  return _instance;
}
