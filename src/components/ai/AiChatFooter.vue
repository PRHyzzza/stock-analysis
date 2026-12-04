<script setup>
/**
 * AiChatFooter — 底部输入区域（含上下文标签 + 文本输入 + 发送按钮）
 */
defineProps({
  disabled: { type: Boolean, default: false },
  selectedStock: { type: Object, default: null },
  inputText: { type: String, default: "" },
  loading: { type: Boolean, default: false },
  globalMode: { type: Boolean, default: false },
});

const emit = defineEmits(["send", "update:inputText", "keydown-catch", "remove-context"]);

function onKeydown(e) {
  // IME 组词中（如中文拼音候选未上屏）不发送、也不阻止默认行为：
  // 否则 Enter 会被吞掉，候选词无法上屏
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    emit("send");
  }
}
</script>

<template>
  <div class="modal-footer">
    <div class="stock-context" v-if="selectedStock">
      <span class="context-tag">{{ selectedStock.name }}({{ selectedStock.code }})</span>
      <button
        v-if="globalMode"
        class="context-remove"
        title="移除引用"
        @click="emit('remove-context')"
      >×</button>
    </div>
    <div class="input-row">
      <textarea
        :value="inputText"
        class="msg-input"
        :placeholder="globalMode ? '输入你的问题，如：最近有什么热点新闻？（@600519 可引用个股）' : selectedStock ? `问关于 ${selectedStock.name} 的问题...` : '请先选中一只股票...'"
        :disabled="disabled"
        rows="1"
        @input="emit('update:inputText', $event.target.value)"
        @keydown="onKeydown"
      ></textarea>
      <button
        class="btn-send"
        :class="{ 'is-loading': loading }"
        :disabled="!inputText.trim() || disabled"
        @click="emit('send')"
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
          <path d="M22 2L11 13M22 2l-7 20-4-9-9-4 20-7z" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </button>
    </div>
  </div>
</template>

<style scoped>
.modal-footer {
  flex-shrink: 0;
  padding: 14px 24px 20px;
  border-top: 1px solid var(--border);
}

.stock-context {
  margin-bottom: 10px;
}

.context-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 10px;
  background: var(--apricot-wash);
  color: var(--rust);
  border-radius: var(--radius-full);
  font-size: 11px;
  font-weight: 600;
}

.context-remove {
  margin-left: 6px;
  border: none;
  background: transparent;
  color: var(--rust);
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
  padding: 0 2px;
  border-radius: var(--radius-full);
  opacity: 0.6;
  transition: opacity var(--transition-fast), background-color var(--transition-fast);
}

.context-remove:hover {
  opacity: 1;
  background: var(--hover-bg);
}

.context-remove:active {
  transform: scale(0.94);
}

.input-row {
  display: flex;
  gap: 10px;
  align-items: flex-end;
}

.msg-input {
  flex: 1;
  min-height: 40px;
  padding: 10px 14px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  font-size: 14px;
  font-family: inherit;
  background: var(--fog);
  color: var(--text-primary);
  resize: none;
  line-height: 1.5;
  max-height: 120px;
  transition:
    border-color var(--transition-fast),
    background-color var(--transition-fast),
    box-shadow var(--transition-fast);
}

.msg-input:focus {
  border-color: var(--rust);
  background: var(--card-bg);
  box-shadow: var(--focus-glow);
}

.msg-input:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.msg-input::placeholder {
  color: var(--dove);
}

.btn-send {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  border: none;
  border-radius: var(--radius-full);
  background: var(--ink);
  color: var(--white);
  cursor: pointer;
  transition: all var(--transition-fast);
  flex-shrink: 0;
}

.btn-send:hover:not(:disabled) {
  background: var(--ink-deep);
}

.btn-send:active:not(:disabled) {
  transform: scale(0.96);
}

.btn-send:disabled {
  opacity: 0.3;
  cursor: not-allowed;
}

/* 生成中：图标缓慢旋转提示「回答正在输出」 */
.btn-send.is-loading svg {
  animation: sendSpin 1.2s linear infinite;
}

@keyframes sendSpin {
  from {
    transform: rotate(0deg);
  }
  to {
    transform: rotate(360deg);
  }
}
</style>
