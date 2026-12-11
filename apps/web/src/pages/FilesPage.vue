<script setup lang="ts">
import { ref, watch, onBeforeUnmount } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import CodeEditor from '../components/CodeEditor.vue';
import { tool, upload, download, allowed, state, type Host } from '../api';
const props = defineProps<{ host?: Host }>();
const folder = ref(''), entries = ref<any[]>([]), offset = ref(0), nextOffset = ref<number | null>(null), total = ref(0), busy = ref(false), error = ref('');
const uploading = ref(false), uploadPercent = ref(0), uploadName = ref('');
let uploadAbort: AbortController | undefined;
const current = ref(''), text = ref(''), original = ref(''), revision = ref(''), complete = ref(true);
watch(text, value => { state.dirty = value !== original.value; });
function discard() { return !state.dirty || window.confirm('文件尚未保存，确定放弃这些修改吗？'); }
async function list(start = 0) {
  if (!props.host) return; error.value = ''; busy.value = true;
  try { const result = await tool('list_directory', { host_id: props.host._id, path: folder.value, offset: start, length: 200 }); folder.value = result.path; entries.value = result.entries; offset.value = start; nextOffset.value = result.nextOffset; total.value = result.total; }
  catch (e) { error.value = (e as Error).message; } finally { busy.value = false; }
}
async function open(entry: any) {
  if (!props.host || !discard()) return;
  if (entry.type === 'directory') { folder.value = entry.path; await list(); return; }
  busy.value = true; error.value = '';
  try { const result = await tool('read_file', { host_id: props.host._id, path: entry.path, length: 5000 }); current.value = result.path; original.value = result.content; text.value = result.content; revision.value = result.sha256; complete.value = result.complete; state.dirty = false; }
  catch (e) { error.value = (e as Error).message; } finally { busy.value = false; }
}
async function save() {
  if (!props.host || !complete.value) return; busy.value = true; error.value = '';
  try { const result = await tool('write_file', { host_id: props.host._id, path: current.value, content: text.value, expected_sha256: revision.value }); revision.value = result.sha256; original.value = text.value; state.dirty = false; ElMessage.success('文件已保存'); await list(offset.value); }
  catch (e) { error.value = (e as Error).message; } finally { busy.value = false; }
}
async function create(directory: boolean) {
  if (!props.host) return;
  try { const { value } = await ElMessageBox.prompt('输入完整的远程路径', directory ? '新建目录' : '新建文件', { inputValue: folder.value.replace(/\/$/, '') + '/' }); await tool(directory ? 'create_directory' : 'write_file', { host_id: props.host._id, path: value, ...(directory ? {} : { content: '' }) }); await list(); }
  catch (e) { if (e instanceof Error) error.value = e.message; }
}
async function move(entry: any) {
  if (!props.host) return;
  try { const { value } = await ElMessageBox.prompt('目标必须位于已授权根目录，已有目标不会被覆盖。', '移动 / 重命名', { inputValue: entry.path }); await tool('move_file', { host_id: props.host._id, source: entry.path, destination: value }); await list(offset.value); }
  catch (e) { if (e instanceof Error) error.value = e.message; }
}
async function pickFile(event: Event) {
  const input = event.target as HTMLInputElement, file = input.files?.[0]; if (!file || !props.host || uploading.value) return;
  const hostId = props.host._id, targetFolder = folder.value;
  uploading.value = true; uploadPercent.value = 0; uploadName.value = file.name; error.value = '';
  const abort = new AbortController(); uploadAbort = abort;
  try {
    await upload(hostId, (targetFolder.endsWith('/') ? targetFolder.slice(0, -1) : targetFolder) + '/' + file.name, file,
      (received, total) => { uploadPercent.value = total ? Math.min(100, Math.floor(received * 100 / total)) : 100; }, abort.signal);
    if (props.host?._id === hostId && folder.value === targetFolder) await list();
    ElMessage.success('上传完成');
  } catch (e) { error.value = (e as Error).message; }
  finally { input.value = ''; uploading.value = false; uploadAbort = undefined; }
}
async function downloadEntry(entry: any) { if (!props.host) return; try { await download(props.host._id, entry.path); } catch (e) { error.value = (e as Error).message; } }
watch(() => props.host?._id, () => { current.value = ''; text.value = ''; original.value = ''; state.dirty = false; folder.value = props.host?.roots[0] ?? ''; if (folder.value) void list(); }, { immediate: true });
onBeforeUnmount(() => { uploadAbort?.abort(); state.dirty = false; });
</script>
<template><div class="section-head"><div><h2>文件工作区</h2><p>精确版本校验、原子替换与目录边界保护。只支持授权目录内的文件。</p></div><span v-if="state.dirty" class="unsaved">有未保存的修改</span></div><el-alert v-if="error" :title="error" type="error" :closable="false" /><div class="toolbar"><el-input v-model="folder" class="grow" placeholder="绝对 SFTP 路径" @keyup.enter="list()" /><el-button :loading="busy" :disabled="!host" @click="list()">打开目录</el-button><el-button :disabled="!host || !allowed(host._id, 'write')" @click="create(true)">新建目录</el-button><el-button :disabled="!host || !allowed(host._id, 'write')" @click="create(false)">新建文件</el-button><label v-if="host && allowed(host._id, 'write')" class="upload-button">上传文件<input type="file" hidden :disabled="uploading" @change="pickFile" /></label></div><div v-if="uploading" class="panel" style="margin-bottom:12px"><div class="toolbar"><span class="grow">{{ uploadName }} · {{ uploadPercent === 100 ? '正在校验并完成上传' : '正在上传' }}</span><el-button :disabled="uploadPercent === 100" @click="uploadAbort?.abort()">取消上传</el-button></div><el-progress :percentage="uploadPercent" /></div><div class="file-layout"><div class="file-list"><el-table :data="entries" size="small" max-height="600" @row-dblclick="open"><el-table-column label="名称" min-width="170"><template #default="{row}"><el-button link type="primary" @click="open(row)">{{ row.type === 'directory' ? '▸ ' : '' }}{{ row.name }}</el-button></template></el-table-column><el-table-column prop="size" label="字节" width="90" /><el-table-column label="操作" width="115"><template #default="{row}"><el-button v-if="row.type === 'file'" link @click="downloadEntry(row)">下载</el-button><el-button v-if="host && allowed(host._id, 'write')" link @click="move(row)">移动</el-button></template></el-table-column></el-table><div class="toolbar"><el-button size="small" :disabled="offset === 0" @click="list(Math.max(0,offset-200))">上一页</el-button><span>{{ total }} 项</span><el-button size="small" :disabled="nextOffset === null" @click="list(nextOffset ?? 0)">下一页</el-button></div></div><div class="file-editor"><template v-if="current"><div class="toolbar"><code class="grow">{{ current }}</code><el-button :disabled="!state.dirty || !complete || !host || !allowed(host._id, 'write')" type="primary" :loading="busy" @click="save">保存修改</el-button></div><el-alert v-if="!complete" title="当前仅加载前 5000 行，已禁用整体保存。请下载文件或使用 MCP 精确编辑工具。" type="warning" :closable="false" /><CodeEditor v-model="text" :filename="current" :readonly="!complete || !host || !allowed(host._id, 'write')" /><p class="hint">SHA-256：{{ revision }}</p></template><el-empty v-else description="选择一个文本文件进行编辑" /></div></div></template>
