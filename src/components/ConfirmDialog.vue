<script setup>
defineProps({
  show: { type: Boolean, default: false },
  title: { type: String, default: "确认操作" },
  message: { type: String, default: "" },
  confirmText: { type: String, default: "确认" },
  cancelText: { type: String, default: "取消" },
  danger: { type: Boolean, default: false },
});

const emit = defineEmits(["confirm", "cancel"]);
</script>

<template>
  <Teleport to="body">
    <div v-if="show" class="confirm-overlay" @click.self="emit('cancel')">
      <div class="confirm-card">
        <div class="confirm-icon" :class="{ danger }">
          <svg v-if="danger" width="24" height="24" viewBox="0 0 24 24" fill="none">
            <circle cx="12" cy="12" r="10" stroke="currentColor" stroke-width="2"/>
            <path d="M12 8v4M12 16h.01" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
          </svg>
          <svg v-else width="24" height="24" viewBox="0 0 24 24" fill="none">
            <circle cx="12" cy="12" r="10" stroke="currentColor" stroke-width="2"/>
            <path d="M12 8v4M12 16h.01" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
          </svg>
        </div>
        <div class="confirm-body">
          <p class="confirm-title">{{ title }}</p>
          <p class="confirm-message">{{ message }}</p>
        </div>
        <div class="confirm-actions">
          <button class="confirm-btn confirm-btn-cancel" @click="emit('cancel')">{{ cancelText }}</button>
          <button class="confirm-btn" :class="danger ? 'confirm-btn-danger' : 'confirm-btn-primary'" @click="emit('confirm')">
            {{ confirmText }}
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.confirm-overlay {
  position: fixed;
  inset: 0;
  background: var(--overlay-bg);
  backdrop-filter: var(--overlay-blur);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 1100;
  animation: fadeIn 0.15s ease;
}

.confirm-card {
  background: var(--card-bg);
  border-radius: var(--radius-lg);
  padding: 28px 32px 24px;
  width: 360px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 16px;
  box-shadow: var(--shadow-modal);
  animation: scaleIn 0.18s ease;
}

@keyframes scaleIn {
  from { transform: scale(0.92); opacity: 0; }
  to { transform: scale(1); opacity: 1; }
}

.confirm-icon {
  width: 48px;
  height: 48px;
  border-radius: var(--radius-full);
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--rust);
  background: var(--apricot-wash);
}
.confirm-icon.danger {
  color: var(--red);
  background: var(--red-bg);
}

.confirm-body {
  text-align: center;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.confirm-title {
  font-size: 16px;
  font-weight: 700;
  color: var(--text-primary);
  letter-spacing: -0.01em;
}

.confirm-message {
  font-size: 13px;
  color: var(--text-secondary);
  line-height: 1.5;
}

.confirm-actions {
  display: flex;
  gap: 10px;
  width: 100%;
  margin-top: 4px;
}

.confirm-btn {
  flex: 1;
  padding: 10px 20px;
  border: none;
  border-radius: var(--radius-full);
  font-size: 14px;
  font-weight: 600;
  font-family: inherit;
  cursor: pointer;
  transition: all var(--transition-fast);
}
.confirm-btn:active {
  transform: scale(0.98);
}
.confirm-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.confirm-btn-cancel {
  background: var(--fog);
  color: var(--text-secondary);
}
.confirm-btn-cancel:hover {
  background: var(--hover-bg-strong);
  color: var(--text-primary);
}

.confirm-btn-primary {
  background: var(--rust);
  color: var(--white);
}
.confirm-btn-primary:hover {
  background: var(--ink);
}

.confirm-btn-danger {
  background: var(--red);
  color: var(--white);
}
.confirm-btn-danger:hover {
  filter: brightness(0.92);
}
</style>
