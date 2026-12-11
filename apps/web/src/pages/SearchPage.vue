<script setup lang="ts">
import { ref, watch, onBeforeUnmount } from 'vue';
import { tool, type Host } from '../api';
const props = defineProps<{ host?: Host }>();
const path = ref(''), pattern = ref(''), mode = ref('content'), regex = ref(false), hidden = ref(false), id = ref(''), status = ref('尚未开始'), results = ref<any[]>([]), error = ref(''), truncated = ref(false), scanned = ref(0); let timer: ReturnType<typeof setTimeout> | undefined, offset = 0;
watch(() => props.host?._id, () => { path.value = props.host?.roots[0] ?? ''; }, { immediate: true });
async function poll() {
  try { const r = await tool('get_more_search_results', { session_id: id.value, offset, length: 200 }); results.value.push(...r.results); offset = r.nextOffset; status.value = r.status; scanned.value = r.scanned; truncated.value = r.truncated; if (r.error) error.value = r.error; if (r.status === 'running' || offset < r.totalAvailable) timer = setTimeout(poll, 600); }
  catch (e) { error.value = (e as Error).message; status.value = '失败'; }
}
async function start() {
  if (!props.host) return; if (timer) clearTimeout(timer); error.value = ''; results.value = []; offset = 0; truncated.value = false;
  try { const r = await tool('start_search', { host_id: props.host._id, path: path.value, pattern: pattern.value, searchType: mode.value, literalSearch: !regex.value, ignoreCase: true, includeHidden: hidden.value }); id.value = r.session_id; status.value = r.status; await poll(); }
  catch (e) { error.value = (e as Error).message; }
}
async function stop() { try { await tool('stop_search', { session_id: id.value }); } catch (e) { error.value = (e as Error).message; } }
onBeforeUnmount(() => { if (timer) clearTimeout(timer); });
</script>
<template><div class="section-head"><div><h2>文件与代码搜索</h2><p>结果逐步返回；最多扫描 5000 个条目、读取 8 MiB 内容，单次最长 30 秒。</p></div><el-tag>{{ status }} · {{ scanned }} 个条目</el-tag></div><el-alert v-if="error" :title="error" type="error" :closable="false" /><div class="toolbar"><el-input v-model="path" placeholder="搜索根目录" /><el-input v-model="pattern" placeholder="要搜索的文本或正则表达式" @keyup.enter="start" /><el-select v-model="mode" style="width:140px"><el-option value="content" label="文件内容" /><el-option value="files" label="文件名称" /></el-select></div><div class="toolbar"><el-checkbox v-model="regex">正则表达式</el-checkbox><el-checkbox v-model="hidden">包含隐藏文件</el-checkbox><el-button type="primary" :disabled="!host || !pattern || status === 'running'" @click="start">开始搜索</el-button><el-button :disabled="status !== 'running'" @click="stop">停止</el-button></div><el-alert v-if="truncated" title="搜索触及资源上限，结果并非完整全集；缩小目录范围后再搜索。" type="warning" :closable="false" /><el-table :data="results" stripe><el-table-column prop="path" label="路径" min-width="300" /><el-table-column prop="line" label="行" width="80" /><el-table-column prop="text" label="匹配内容" min-width="360" show-overflow-tooltip /></el-table></template>
