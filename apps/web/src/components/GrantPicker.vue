<script setup lang="ts">
import { computed } from 'vue';
import { ElMessageBox } from 'element-plus';
import { t, locale } from '../locale';
import { allowed, type Host, type Grant, type Capability } from '../api';

const props = withDefaults(defineProps<{
  hosts: Host[]; modelValue: Grant[]; scopes?: Capability[]; bulk?: boolean;
}>(), { scopes: () => ['read', 'write', 'exec'], bulk: false });
const emit = defineEmits<{ 'update:modelValue': [value: Grant[]] }>();
const rows = computed(() => props.hosts.filter(h => h.enabled));
const selectedCount = computed(() => props.modelValue.filter(g => g.capabilities.length && rows.value.some(h => h._id === g.hostId)).length);
const canGrant = (h: Host, capability: Capability) =>
  props.scopes.includes(capability) && allowed(h._id, capability) && (capability !== 'exec' || h.allowExec);
const enabledCapabilities = (h: Host, requested: Capability[]) => requested.filter(c => canGrant(h, c));
const permissionSets: Record<'read' | 'write' | 'exec', Capability[]> = {
  read: ['read'], write: ['read', 'write'], exec: ['read', 'write', 'exec']
};
const selectableCount = (level: 'read' | 'write' | 'exec') =>
  rows.value.filter(h => enabledCapabilities(h, permissionSets[level]).length > 0).length;
const canBulk = (level: 'read' | 'write' | 'exec') => {
  const total = selectableCount(level);
  return total > 0 && total <= 100;
};
function selected(host: string, capability: Capability) {
  return props.modelValue.some(g => g.hostId === host && g.capabilities.includes(capability));
}
function toggle(hostId: string, capability: Capability, enabled: boolean) {
  const host = rows.value.find(h => h._id === hostId);
  if (!host || !canGrant(host, capability)) return;
  const values = props.modelValue.map(g => ({ ...g, capabilities: [...g.capabilities] }));
  let row = values.find(g => g.hostId === hostId);
  if (!row) { row = { hostId, capabilities: [] }; values.push(row); }
  row.capabilities = enabled ? [...new Set([...row.capabilities, capability])] : row.capabilities.filter(c => c !== capability);
  emit('update:modelValue', values.filter(g => g.capabilities.length));
}
async function selectAll(level: 'read' | 'write' | 'exec') {
  if (!canBulk(level)) return;
  // Use concrete, currently enabled host IDs. Never create a wildcard grant
  // that would silently include servers added after this approval.
  const grants = rows.value.map(h => ({
    hostId: h._id,
    capabilities: enabledCapabilities(h, permissionSets[level])
  })).filter(g => g.capabilities.length > 0);
  const execCount = grants.filter(g => g.capabilities.includes('exec')).length;
  if (execCount) {
    try {
      await ElMessageBox.confirm(
        locale.value === 'en' ? `This MCP client may run commands as the configured OS account on ${execCount} execution-enabled hosts. Execution is not restricted by file roots. Confirm bulk selection?` : `将允许此 MCP 客户端在 ${execCount} 台已启用终端的服务器上，以对应系统账号执行命令。命令执行不受文件根目录约束。确定批量选择？`,
        t('确认批量授权终端执行'),
        { type: 'warning', confirmButtonText: t('确认选择'), cancelButtonText: t('取消') }
      );
    } catch { return; }
  }
  emit('update:modelValue', grants);
}
function clearAll() { emit('update:modelValue', []); }
</script>
<template>
  <div v-if="bulk" class="panel" style="margin:12px 0;padding:14px">
    <strong>{{ t('批量授权当前服务器') }}</strong>
    <p class="hint">{{ t('一键选择全部可授权的已启用服务器，仍可在下方单独调整。只包含本次选择时存在的服务器；后续新加服务器不会自动授权。') }}</p>
    <div class="toolbar">
      <el-button :disabled="!canBulk('read')" @click="selectAll('read')">{{ locale === 'en' ? 'All read-only (' + selectableCount('read') + ')' : '全部只读（' + selectableCount('read') + ' 台）' }}</el-button>
      <el-button :disabled="!canBulk('write')" @click="selectAll('write')">{{ locale === 'en' ? 'All read/write (' + selectableCount('write') + ')' : '全部读写（' + selectableCount('write') + ' 台）' }}</el-button>
      <el-button type="warning" plain :disabled="!canBulk('exec')" @click="selectAll('exec')">{{ locale === 'en' ? 'All available permissions (' + selectableCount('exec') + ')' : '全部可用权限（' + selectableCount('exec') + ' 台）' }}</el-button>
      <el-button :disabled="!modelValue.length" @click="clearAll">{{ t('清空选择') }}</el-button>
    </div>
    <p class="hint">{{ locale === 'en' ? selectedCount + ' selected; execution is available only on hosts that explicitly enable it and are grantable by this account. Each token supports up to 100 hosts.' : '已选择 ' + selectedCount + ' 台；终端执行仅授予主机明确启用了执行权限且当前账号可授予的主机。单个令牌最多可授权 100 台服务器。' }}</p>
    <el-alert v-if="selectableCount('exec') > 100" :title="t('可授权主机超过 100 台，当前令牌授权上限为 100 台，请分批创建令牌。')" type="warning" :closable="false" />
  </div>
  <div class="grant-grid">
    <div v-for="host in rows" :key="host._id" class="grant-row">
      <strong>{{ host.name }}</strong>
      <el-checkbox v-for="cap in scopes" :key="cap" :model-value="selected(host._id, cap)"
        :disabled="!canGrant(host, cap)"
        @change="(value: string | number | boolean) => toggle(host._id, cap, Boolean(value))">
        {{ {read:t('读取'),write:t('写入'),exec:t('终端执行')}[cap] }}
      </el-checkbox>
    </div>
    <el-empty v-if="!rows.length" :description="t('请先添加并启用主机')" :image-size="60" />
  </div>
  <p class="hint">{{ t('终端执行具有远程操作系统账号的全部权限，不受文件目录限制。只授予确实需要的权限。') }}</p>
</template>
