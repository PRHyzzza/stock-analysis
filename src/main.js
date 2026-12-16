import { createApp } from "vue";
import App from "./App.vue";
import "./assets/main.css";

// 清理已删除功能（模拟盘/持仓/选股分）遗留的本地数据
for (const key of Object.keys(localStorage)) {
  if (/^stock-analysis-(paper-|positions$|hot-select$)/.test(key)) localStorage.removeItem(key);
}

createApp(App).mount("#app");
