<script setup>
/**
 * PaperGroupSidebar.vue — 模拟盘分组的侧栏
 *
 * 组行只做切换；重命名/新建/删除走居中对话框，列表内不出现输入框。
 */
import { ref, nextTick } from "vue";

const props = defineProps({
  groups: { type: Array, default: () => [] },
  activeGroupId: { type: String, default: "" },
});
const emit = defineEmits(["select", "create", "remove", "rename"]);

const dialog = ref(null); // { mode: "create"|"rename"|"delete", id?, name? }
const dialogName = ref("");
const dialogCash = ref(100000);
const dialogError = ref("");
const dialogInput = ref(null);
const dialogBox = ref(null);

function cashText(g) {
  const n = Number(g?.cash);
  return Number.isFinite(n) ? n.toFixed(2) : "--";
}

function positionCount(g) {
  return Array.isArray(g?.positions) ? g.positions.length : 0;
}

function autoOn(g) {
  return g?.auto?.enabled === true;
}

function lastScan(g) {
  const at = Number(g?.auto?.lastScanAt || 0);
  if (!at) return "";
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function nameTaken(name, exceptId = "") {
  const n = name.trim().toLowerCase();
  return props.groups.some((g) => g.id !== exceptId && String(g.name).trim().toLowerCase() === n);
}

function focusDialog() {
  nextTick(() => {
    if (dialog.value?.mode === "delete") dialogBox.value?.focus();
    else dialogInput.value?.focus();
  });
}

function openCreate() {
  dialog.value = { mode: "create" };
  dialogName.value = "";
  dialogCash.value = 100000;
  dialogError.value = "";
  focusDialog();
}

function openRename(g) {
  dialog.value = { mode: "rename", id: g.id };
  dialogName.value = g.name;
  dialogError.value = "";
  focusDialog();
}

function openDelete(g) {
  if (props.groups.length <= 1) return;
  dialog.value = { mode: "delete", id: g.id, name: g.name };
  dialogError.value = "";
  focusDialog();
}

function closeDialog() {
  dialog.value = null;
  dialogError.value = "";
}

function confirmDialog() {
  const d = dialog.value;
  if (!d) return;

  if (d.mode === "delete") {
    closeDialog();
    emit("remove", d.id);
    return;
  }

  const name = dialogName.value.trim();
  if (!name) {
    dialogError.value = "请输入分组名称";
    dialogInput.value?.focus();
    return;
  }
  if (nameTaken(name, d.mode === "rename" ? d.id : "")) {
    dialogError.value = "已有同名分组";
    dialogInput.value?.focus();
    return;
  }

  if (d.mode === "create") {
    const cash = Number(dialogCash.value);
    closeDialog();
    emit("create", name, Number.isFinite(cash) && cash >= 10000 ? cash : undefined);
    return;
  }

  const current = props.groups.find((g) => g.id === d.id);
  closeDialog();
  if (!current || current.name === name) return;
  emit("rename", d.id, name);
}

const titles = { create: "新建分组", rename: "重命名分组", delete: "删除分组" };
</script>

<template>
  <aside class="paper-sidebar">
    <div class="sidebar-head">
      <span class="head-title">策略组</span>
      <button class="icon-btn" title="新建分组" aria-label="新建分组" @click="openCreate">＋</button>
    </div>

    <div class="group-list">
      <div
        v-for="g in groups"
        :key="g.id"
        class="group-row"
        :class="{ active: g.id === activeGroupId }"
        @click="emit('select', g.id)"
      >
        <div class="group-top">
          <span class="group-dot" :class="{ on: autoOn(g) }" :title="autoOn(g) ? '自动买入已开启' : '自动买入未开启'"></span>
          <span class="group-name" title="双击重命名" @dblclick.stop="openRename(g)">{{ g.name }}</span>
          <div class="row-actions">
            <button class="row-act" title="重命名" aria-label="重命名" @click.stop="openRename(g)">✎</button>
            <button
              class="row-act danger"
              :disabled="groups.length <= 1"
              :title="groups.length <= 1 ? '至少保留一个分组' : '删除分组'"
              aria-label="删除分组"
              @click.stop="openDelete(g)"
            >×</button>
          </div>
        </div>

        <div class="group-meta">
          <span class="meta-cash">现金 {{ cashText(g) }}</span>
          <span>{{ positionCount(g) }} 仓</span>
        </div>
        <div v-if="lastScan(g)" class="group-scan">扫描 {{ lastScan(g) }}</div>
      </div>
    </div>
  </aside>

  <Teleport to="body">
    <div v-if="dialog" class="group-dialog-overlay" @click.self="closeDialog" @keydown.esc="closeDialog">
      <div ref="dialogBox" class="group-dialog" role="dialog" aria-modal="true" tabindex="-1">
        <div class="dialog-title">{{ titles[dialog.mode] }}</div>

        <template v-if="dialog.mode !== 'delete'">
          <input
            ref="dialogInput"
            v-model="dialogName"
            class="dialog-input"
            :class="{ invalid: dialogError }"
            placeholder="分组名称"
            @keydown.enter="confirmDialog"
          />
          <label v-if="dialog.mode === 'create'" class="dialog-field">
            <span>初始资金</span>
            <input v-model="dialogCash" type="number" min="10000" step="10000" />
          </label>
          <div v-if="dialogError" class="dialog-error">{{ dialogError }}</div>
        </template>
        <div v-else class="dialog-text">
          「{{ dialog.name }}」的现金、持仓、成交、净值与自选池会一并移除，不可恢复。
        </div>

        <div class="dialog-actions">
          <button class="dialog-btn" @click="closeDialog">取消</button>
          <button
            class="dialog-btn"
            :class="dialog.mode === 'delete' ? 'danger' : 'primary'"
            @click="confirmDialog"
          >{{ dialog.mode === 'delete' ? '删除' : '保存' }}</button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.paper-sidebar {
  width: 220px;
  flex-shrink: 0;
  border-right: 1px solid var(--border-light);
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.sidebar-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 14px 8px;
}
.head-title {
  font-size: 12px;
  color: var(--text-muted);
  letter-spacing: 0.04em;
}
.icon-btn {
  border: none;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  font-size: 15px;
  line-height: 1;
  padding: 2px 6px;
  border-radius: var(--radius-sm);
}
.icon-btn:hover {
  color: var(--text-primary);
  background: var(--hover-bg);
}
.group-list {
  overflow-y: auto;
  padding: 2px 8px 12px;
}
.group-row {
  padding: 9px 10px;
  border-radius: var(--radius-md);
  cursor: pointer;
  margin-bottom: 4px;
  transition: background-color var(--transition-fast);
}
.group-row:hover {
  background: var(--hover-bg);
}
.group-row.active {
  background: var(--active-bg);
}
.group-top {
  display: flex;
  align-items: center;
  gap: 7px;
}
.group-dot {
  width: 7px;
  height: 7px;
  border-radius: var(--radius-full);
  background: var(--dove);
  flex-shrink: 0;
}
.group-dot.on {
  background: var(--green);
}
.group-name {
  flex: 1;
  min-width: 0;
  font-size: 13px;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.row-actions {
  display: flex;
  gap: 1px;
  flex-shrink: 0;
  opacity: 0.55;
  transition: opacity var(--transition-fast);
}
.group-row:hover .row-actions,
.group-row.active .row-actions {
  opacity: 1;
}
.row-act {
  border: none;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  font-size: 13px;
  line-height: 1;
  padding: 3px 4px;
  border-radius: var(--radius-sm);
}
.row-act:hover {
  color: var(--text-primary);
  background: var(--card-bg);
}
.row-act.danger:hover {
  color: var(--danger-ink);
  background: var(--danger-bg);
}
.row-act:disabled {
  opacity: 0.3;
  cursor: not-allowed;
}
.group-meta {
  display: flex;
  gap: 10px;
  margin-top: 3px;
  padding-left: 14px;
  font-size: 11px;
  color: var(--text-secondary);
}
.group-scan {
  padding-left: 14px;
  margin-top: 2px;
  font-size: 10px;
  color: var(--text-muted);
}

/* ===== 分组对话框 ===== */
.group-dialog-overlay {
  position: fixed;
  inset: 0;
  z-index: 1100;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--overlay-bg);
  backdrop-filter: var(--overlay-blur);
}
.group-dialog {
  width: 340px;
  max-width: 92vw;
  padding: 18px;
  background: var(--card-bg);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-modal);
  outline: none;
}
.dialog-title {
  margin-bottom: 14px;
  font-size: 14px;
  font-weight: 600;
  color: var(--text-primary);
}
.dialog-input {
  width: 100%;
  box-sizing: border-box;
  padding: 7px 9px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  color: var(--text-primary);
  font-size: 13px;
  outline: none;
}
.dialog-input:focus {
  border-color: var(--rust);
  box-shadow: var(--focus-glow);
}
.dialog-input.invalid {
  border-color: var(--danger-edge);
}
.dialog-field {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-top: 12px;
  font-size: 12px;
  color: var(--text-secondary);
}
.dialog-field input {
  width: 140px;
  padding: 5px 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  color: var(--text-primary);
  font-size: 12px;
}
.dialog-error {
  margin-top: 8px;
  font-size: 11px;
  color: var(--danger-ink);
}
.dialog-text {
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-secondary);
}
.dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 18px;
}
.dialog-btn {
  padding: 6px 16px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--card-bg);
  color: var(--text-secondary);
  font-size: 12px;
  cursor: pointer;
}
.dialog-btn:hover {
  background: var(--hover-bg);
  color: var(--text-primary);
}
.dialog-btn.primary {
  border-color: var(--rust);
  background: var(--rust);
  color: #fff;
}
.dialog-btn.primary:hover {
  opacity: 0.9;
  color: #fff;
}
.dialog-btn.danger {
  border-color: var(--danger-edge);
  background: var(--danger-bg);
  color: var(--danger-ink);
}
.dialog-btn.danger:hover {
  background: var(--danger-edge);
  color: #fff;
}
</style>