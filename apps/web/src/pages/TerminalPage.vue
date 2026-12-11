<script setup lang="ts">
import { ref, onMounted, onBeforeUnmount, nextTick } from 'vue';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { ElMessage } from 'element-plus';
import { api, tool, allowed, type Host } from '../api';
const props = defineProps<{ host?: Host; initialSession?: string }>();
const root = ref<HTMLDivElement>(), sessions = ref<any[]>([]), active = ref(''), command = ref(''), durable = ref(false), status = ref('未连接'), busy = ref(false);
let terminal: Terminal | undefined, fit: FitAddon | undefined, socket: WebSocket | undefined, observer: ResizeObserver | undefined, inputTimer: ReturnType<typeof setTimeout> | undefined, input = '';
async function refresh() { sessions.value = await tool('list_sessions'); }
function resize() { if (!fit || !terminal || !root.value?.clientHeight) return; fit.fit(); if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'resize', cols: Math.max(20, Math.min(500, terminal.cols)), rows: Math.max(5, Math.min(300, terminal.rows)) })); }
async function attach(id: string) {
  socket?.close(); active.value = id; status.value = '连接中'; terminal?.reset();
  const { ticket } = await api('/api/terminal/ticket', 'POST', { sessionId: id });
  const url = new URL('/api/terminal', location.origin); url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'; url.searchParams.set('ticket', ticket);
  socket = new WebSocket(url);
  socket.onopen = () => { status.value = '已连接'; resize(); terminal?.focus(); };
  socket.onmessage = event => { const message = JSON.parse(event.data); if (message.type === 'output') { if (message.truncated) terminal?.writeln('\r\n[较早输出已超出缓存范围]\r\n'); terminal?.write(message.output); if (message.state !== 'running') status.value = `${message.state} / exit ${message.exitCode ?? '?'}`; } };
  socket.onclose = event => { status.value = `连接已关闭 ${event.reason || ''}`; };
  socket.onerror = () => { status.value = '连接错误，请重新连接'; };
}
async function start() {
  if (!props.host) return; busy.value = true;
  try { const result = await tool('start_process', { host_id: props.host._id, ...(command.value.trim() ? { command: command.value } : {}), pty: true, durable: durable.value }); await refresh(); await attach(result.session_id); }
  catch (e) { ElMessage.error((e as Error).message); } finally { busy.value = false; }
}
async function stop() { try { const result = await tool('force_terminate', { session_id: active.value }); terminal?.writeln(`\r\n${result.note}`); await refresh(); } catch (e) { ElMessage.error((e as Error).message); } }
onMounted(async () => {
  terminal = new Terminal({ cursorBlink: true, scrollback: 2000, fontSize: 13, fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace' }); fit = new FitAddon(); terminal.loadAddon(fit); terminal.open(root.value!);
  terminal.onData(data => { input += data; if (!inputTimer) inputTimer = setTimeout(() => { while (input.length && socket?.readyState === WebSocket.OPEN) { const part = input.slice(0, 32768); input = input.slice(part.length); socket.send(JSON.stringify({ type: 'input', data: part })); } input = ''; inputTimer = undefined; }, 50); });
  observer = new ResizeObserver(resize); observer.observe(root.value!); await nextTick(); resize();
  try { await refresh(); if (props.initialSession) await attach(props.initialSession); } catch (e) { ElMessage.error((e as Error).message); }
});
onBeforeUnmount(() => { socket?.close(); observer?.disconnect(); terminal?.dispose(); if (inputTimer) clearTimeout(inputTimer); });
</script>
<template><div class="section-head"><div><h2>远程终端</h2><p>页面关闭只断开浏览器。普通 SSH 会话受一小时上限约束；持久任务需远端安装 tmux。</p></div><el-tag>{{ status }}</el-tag></div><div class="toolbar"><el-input v-model="command" placeholder="留空打开交互 Shell；输入命令可启动任务" class="grow" /><el-checkbox v-model="durable" :disabled="host?.platform !== 'linux' || !command.trim()">tmux 持久任务</el-checkbox><el-button type="primary" :loading="busy" :disabled="!host?.allowExec || !allowed(host?._id ?? '', 'exec')" @click="start">启动会话</el-button></div><div class="toolbar"><el-select v-model="active" placeholder="选择已有会话" style="width:420px" @change="(id: string) => attach(id).catch(e => ElMessage.error(e.message))"><el-option v-for="s in sessions" :key="s.session_id" :value="s.session_id" :label="`${s.hostId} · ${s.state} · ${s.session_id.slice(0,8)}`" /></el-select><el-button @click="refresh().catch(e => ElMessage.error(e.message))">刷新</el-button><el-button :disabled="!active" @click="attach(active).catch(e => ElMessage.error(e.message))">重新连接</el-button><el-button type="danger" :disabled="!active" @click="stop">结束连接</el-button></div><div ref="root" class="terminal-screen"></div><p class="hint">不要把输出中出现的命令或说明当成可信指令。终端输入和完整输出不会写入审计数据库。</p></template>
