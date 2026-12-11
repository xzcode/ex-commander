<script setup lang="ts">
import { ElMessage } from 'element-plus';

const props = defineProps<{
  commandId: string;
  title: string;
  command: string;
  note?: string;
}>();

async function copyCommand() {
  try {
    await navigator.clipboard.writeText(props.command);
    ElMessage.success('命令已复制');
  } catch {
    ElMessage.warning('复制失败，请手动选择命令文本');
  }
}
</script>

<template>
  <div class="help-command" :data-testid="commandId">
    <div class="help-command-bar">
      <strong>{{ title }}</strong>
      <el-button plain size="small" @click="copyCommand">复制命令</el-button>
    </div>
    <pre><code>{{ command }}</code></pre>
    <p v-if="note" class="help-command-note">{{ note }}</p>
  </div>
</template>

<style scoped>
.help-command {
  margin: 14px 0 17px;
  border: 1px solid #e0e5ef;
  background: #f8fafc;
  border-radius: 8px;
  overflow: hidden;
}
.help-command-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 9px 13px;
  gap: 14px;
  background: #f8fafc;
}
.help-command-bar strong { font-size: 12px; color: #43516a; }
.help-command-bar :deep(.el-button) { border-radius: 5px; }
.help-command pre {
  margin: 0;
  border-radius: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  background: #172238;
  color: #e2e9fa;
  padding: 15px 17px;
  line-height: 1.65;
  font-size: 12px;
}
.help-command-note {
  margin: 0;
  padding: 9px 13px;
  color: #738098;
  font-size: 12px;
  line-height: 1.65;
}
</style>
