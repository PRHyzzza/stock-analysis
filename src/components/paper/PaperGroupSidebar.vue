<script setup>
/**
 * PaperGroupSidebar.vue — 模拟盘分组的侧栏
 *
 * 只展示组状态与触发 CRUD；重命名/删除走行内菜单与两步确认（5 秒退回），不用原生弹窗。
 */
import { ref, onUnmounted } from "vue";

const props = defineProps({
  groups: { type: Array, default: () => [] },
  activeGroupId: { type: String, default: "" },
});
const emit = defineEmits(["select", "create", "remove", "rename"]);

// 行内菜单（同一时间只开一个）
const menuOpenId = ref("");
// 重命名状态
const editingId = ref("");
const editName = ref("");
// 删除两步确认
const confirmingId = ref("");
let confirmTimer = null;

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

function toggleMenu(g) {
  editingId.value = "";
  if (menuOpenId.value === g.id) {
    menuOpenId.value = "";
    return;
  }
  menuOpenId.value = g.id;
  confirmingId.value = "";
}

function startRename(g) {
  menuOpenId.value = "";
  confirmingId.value = "";
  editingId.value = g.id;
  editName.value = g.name;
}

function commitRename() {
  if (!editingId.value) return;
  const name = editName.value.trim();
  const id = editingId.value;
  editingId.value = "";
  if (name) emit("rename", id, name);
}

function cancelRename() {
  editingId.value = "";
}

function requestDelete(g) {
  if (confirmingId.value === g.id) {
    clearConfirmTimer();
    confirmingId.value = "";
    menuOpenId.value = "";
    emit("remove", g.id);
    return;
  }
  confirmingId.value = g.id;
  clearConfirmTimer();
  confirmTimer = setTimeout(() => {
    confirmingId.value = "";
  }, 5000);
}

function clearConfirmTimer() {
  if (confirmTimer) clearTimeout(confirmTimer);
  confirmTimer = null;
}

// 新建分组（行内输入）
const creating = ref(false);
const newName = ref("");

function startCreate() {
  menuOpenId.value = "";
  creating.value = true;
  newName.value = "";
}

function commitCreate() {
  const name = newName.value.trim();
  creating.value = false;
  newName.value = "";
  if (name) emit("create", name);
}

function cancelCreate() {
  creating.value = false;
}

onUnmounted(clearConfirmTimer);
</script>

<template>
  <aside class="paper-sidebar">
    <div class="sidebar-head">
      <span class="head-title">策略组</span>
      <button class="icon-btn" title="新建分组" @click="startCreate">＋</button>
    </div>

    <div v-if="creating" class="create-row">
      <input
        v-model="newName"
        class="inline-input"
        placeholder="分组名称"
        autofocus
        @keydown.enter="commitCreate"
        @keydown.esc="cancelCreate"
        @blur="commitCreate"
      />
    </div>

    <div class="group-list">
      <div
        v-for="g in groups"
        :key="g.id"
        class="group-row"
        :class="{ active: g.id === activeGroupId, editing: g.id === editingId }"
        @click="g.id === editingId ? null : emit('select', g.id)"
      >
        <div class="group-top">
          <span class="group-dot" :class="{ on: autoOn(g) }" :title="autoOn(g) ? '自动买入已开启' : '自动买入未开启'"></span>

          <template v-if="g.id === editingId">
            <input
              v-model="editName"
              class="inline-input"
              @click.stop
              @keydown.enter="commitRename"
              @keydown.esc="cancelRename"
              @blur="commitRename"
            />
          </template>
          <template v-else>
            <span class="group-name">{{ g.name }}</span>
            <button
              class="kebab"
              :class="{ open: menuOpenId === g.id }"
              title="更多操作"
              @click.stop="toggleMenu(g)"
            >⋯</button>
          </template>
        </div>

        <div class="group-meta">
          <span class="meta-cash">现金 {{ cashText(g) }}</span>
          <span>{{ positionCount(g) }} 仓</span>
        </div>
        <div v-if="lastScan(g)" class="group-scan">扫描 {{ lastScan(g) }}</div>

        <!-- 行内菜单 -->
        <div v-if="menuOpenId === g.id && g.id !== editingId" class="menu-pop" @click.stop>
          <button class="menu-item" @click="startRename(g)">重命名</button>
          <button
            class="menu-item danger"
            :class="{ confirming: confirmingId === g.id }"
            @click="requestDelete(g)"
          >
            {{ confirmingId === g.id ? "确认删除？" : "删除分组" }}
          </button>
        </div>
      </div>
    </div>
  </aside>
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
  padding: 2px 4px;
  border-radius: var(--radius-sm);
}
.icon-btn:hover {
  color: var(--text-primary);
  background: var(--hover-bg);
}
.create-row {
  padding: 0 10px 8px;
}
.group-list {
  overflow-y: auto;
  padding: 2px 8px 12px;
}
.group-row {
  position: relative;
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
.group-row.editing {
  cursor: default;
  background: var(--hover-bg);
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
  font-size: 13px;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.kebab {
  border: none;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  font-size: 14px;
  line-height: 1;
  padding: 2px 4px;
  border-radius: var(--radius-sm);
  opacity: 0;
  transition: opacity var(--transition-fast), color var(--transition-fast);
}
.group-row:hover .kebab,
.kebab.open,
.kebab:focus-visible {
  opacity: 1;
}
.kebab:hover,
.kebab.open {
  color: var(--text-primary);
  background: var(--hover-bg);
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
.inline-input {
  flex: 1;
  min-width: 0;
  padding: 3px 7px;
  border: 1px solid var(--rust);
  border-radius: var(--radius-sm);
  background: var(--card-bg);
  color: var(--text-primary);
  font-size: 12px;
  outline: none;
  box-shadow: var(--focus-glow);
}
.menu-pop {
  position: absolute;
  right: 8px;
  top: 36px;
  z-index: 6;
  min-width: 120px;
  padding: 4px;
  background: var(--card-bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-card);
}
.menu-item {
  display: block;
  width: 100%;
  padding: 8px 10px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-secondary);
  text-align: left;
  font-size: 12px;
  cursor: pointer;
}
.menu-item:hover {
  background: var(--hover-bg);
  color: var(--text-primary);
}
.menu-item.danger:hover,
.menu-item.danger.confirming {
  background: var(--danger-bg);
  color: var(--danger-ink);
}
</style>