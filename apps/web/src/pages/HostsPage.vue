<script setup lang="ts">
import { reactive, ref, onMounted } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { api, ApiError, date, state, type Host } from '../api';
import QuickPairDialog from '../components/QuickPairDialog.vue';
const props = defineProps<{ hosts: Host[] }>(); const emit = defineEmits<{ refresh: []; 'open-help': [] }>();
const dialog = ref(false), editing = ref<Host | null>(null), credentials = ref<any[]>([]), busy = ref(false), error = ref('');
const quickPairVisible = ref(false);
const sshAuthMode = ref<'saved' | 'password'>('saved'), sshPassword = ref('');
const agentStatus = ref<Record<string, { connected: boolean; provisioned: boolean; lastSeen?: string }>>({});
const enrollmentDialog = ref(false), enrollmentCode = ref(''), enrollmentHost = ref(''), enrollmentExpiresAt = ref('');
async function refreshAgentStatus() {
  if (state.user?.role !== 'admin') return;
  const rows = await api<Array<{ hostId: string; connected: boolean; provisioned: boolean; lastSeen?: string }>>('/api/agents');
  agentStatus.value = Object.fromEntries(rows.map(row => [row.hostId, row]));
}
onMounted(() => {
  void refreshAgentStatus().catch(() => undefined);
  // A help-page action can open the existing pairing dialog on return.
  if (state.user?.role === 'admin' &&
      new URLSearchParams(location.hash.split('?')[1] ?? '').get('pair') === '1')
    quickPairVisible.value = true;
});
function transportChanged(value: 'ssh' | 'agent' | 'native') {
  sshPassword.value = '';
  sshAuthMode.value = 'saved';
  if (value !== 'ssh') { form.address = '127.0.0.1'; form.port = 22; }
}
async function issueEnrollment(host: Host) {
  try {
    const response = await api<{ hostId: string; enrollmentToken: string; expiresAt: string }>(`/api/agents/${host._id}/enrollment`, 'POST', {});
    enrollmentCode.value = response.enrollmentToken; enrollmentHost.value = response.hostId; enrollmentExpiresAt.value = response.expiresAt; enrollmentDialog.value = true;
    await refreshAgentStatus();
  } catch (e) { ElMessage.error((e as Error).message); }
}
async function revokeAgent(host: Host) {
  try {
    await ElMessageBox.confirm(`撤销“${host.name}”的 Agent 连接凭据？远程 Agent 将断开，需要重新激活。`, '撤销 Agent', { type: 'warning' });
    await api(`/api/agents/${host._id}/revoke`, 'POST', {});
    await refreshAgentStatus(); ElMessage.success('Agent 连接凭据已撤销');
  } catch (e) { if (e instanceof Error && e.message !== 'cancel') ElMessage.error(e.message); }
}
const defaults = () => ({
  // A blank required ID was easy to overlook. Generate a valid stable ID
  // for each new host; users can still replace it before first save.
  _id: 'ssh-' + crypto.randomUUID().replaceAll('-', '').slice(0, 12),
  name: '', address: '', port: 22, username: 'deploy', credentialId: '',
  fingerprint: '', transport: 'native' as 'ssh' | 'agent' | 'native',
  platform: 'linux' as 'linux' | 'windows' | 'macos', rootsText: '/home/deploy',
  tagsText: '', enabled: true, allowExec: false
});
function validateHostFields() {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(form._id))
    throw new Error('主机 ID 只能使用 1～80 位英文字母、数字、下划线或连字符（不能包含空格、中文、句点或 IP 地址中的点）。');
  if (!form.name.trim() || form.name.length > 100)
    throw new Error('显示名称需要 1～100 个字符。');
  if (!/^[A-Za-z0-9.:[\]_-]{1,253}$/.test(form.address))
    throw new Error('SSH 地址请只填写 IP 或主机名，不要包含 ssh://、http://、用户名、端口或空格。');
  if (!form.username.trim() || form.username.length > 80)
    throw new Error('SSH 登录账号不能为空，长度不得超过 80 个字符。');
  if (!Number.isInteger(form.port) || form.port < 1 || form.port > 65535)
    throw new Error('SSH 端口必须是 1～65535 之间的整数。');
  // Direct SSH detects the host key at first use, before submitting credentials.
  // Existing pinned fingerprints and SSH tunnel Agents stay strictly verified.
  if (form.transport === 'agent' && !/^SHA256:[A-Za-z0-9+/]{43}=?$/.test(form.fingerprint.trim()))
    throw new Error('旧版 SSH 隧道 Agent 需要完整的可信 SSH 服务器指纹（SHA256:…）。');
  if (form.transport === 'ssh' && form.fingerprint.trim() &&
      !/^SHA256:[A-Za-z0-9+/]{43}=?$/.test(form.fingerprint.trim()))
    throw new Error('手动填写的 SSH 服务器主机指纹格式不正确（SHA256:…）。');
  const roots = form.rootsText.split('\n').map(p => p.trim()).filter(Boolean);
  if (!roots.length || roots.length > 20 || roots.some(p => !p.startsWith('/') || p.length > 1024))
    throw new Error('SFTP 根目录必须有 1～20 行以 / 开头的绝对路径；Linux 例子：/home/agent，Windows 例子：/C:/Users/agent。');
}
const validationHelp: Record<string, string> = {
  'host._id': '主机 ID：只允许英文字母、数字、_ 和 -，最长 80 位',
  'host.name': '显示名称：不能为空，最多 100 字符',
  'host.address': 'SSH 地址：只填 IP 或主机名，不能包含用户名、协议或端口',
  'host.port': 'SSH 端口：请填写 1～65535',
  'host.username': 'SSH 登录账号：不能为空，最多 80 字符',
  'host.fingerprint': '无法验证 SSH 服务器身份；请使用首次连接自动识别，或在高级选项填写可信 SHA256 主机指纹',
  'host.credentialId': 'SSH 凭据：请选择已保存的密钥或密码',
  'host.roots': 'SFTP 根目录：至少一条以 / 开头的绝对路径',
  'host.transport': '连接方式：请选择直接 SSH',
  'password': 'SSH 登录密码：不能为空，最多 4096 字符',
  'expectedRevision': '主机版本已变化：请刷新后重新编辑'
};
function hostFormError(e: unknown): string {
  if (e instanceof ApiError && e.code === 'VALIDATION' && e.issues.length) {
    // Show field names and fixed guidance only; never echo raw request values
    // or the SSH password even when a validation error occurs.
    const problems = [...new Set(e.issues.map(issue => {
      const key = issue.path.replace(/\.\d+$/, '');
      return validationHelp[key] ?? validationHelp[key.split('.').slice(0, 2).join('.')]
        ?? (issue.path ? '字段 ' + issue.path + ' 格式不符合要求' : '请求格式不正确');
    }))];
    return '主机参数校验失败：' + problems.slice(0, 4).join('；');
  }
  return e instanceof Error ? e.message : '保存主机失败';
}
const form = reactive(defaults());
async function open(host?: Host) {
  error.value = ''; sshPassword.value = ''; sshAuthMode.value = 'saved';
  credentials.value = await api('/api/credentials'); editing.value = host ?? null;
  Object.assign(form, defaults(), host ? { ...host, transport: host.transport ?? 'ssh', rootsText: host.roots.join('\n'), tagsText: host.tags.join(', ') } : {}); dialog.value = true;
}
async function save() {
  busy.value = true; error.value = '';
  try {
    const usePassword = form.transport === 'ssh' && sshAuthMode.value === 'password';
    validateHostFields();
    if (usePassword && (sshPassword.value.length < 1 || sshPassword.value.length > 4096))
      throw new Error('SSH 密码必须为 1～4096 个字符');
    if (form.transport === 'ssh' && !usePassword && !form.credentialId)
      throw new Error('请选择一份已保存的 SSH 密钥或密码凭据，或切换到「直接输入 SSH 密码」。');

    // First-use trust follows normal SSH clients: discover without a password,
    // let the owner explicitly accept the server key, then pin it permanently.
    // On a future host-key change the regular SSH probe rejects the connection.
    const changedTarget = Boolean(editing.value &&
      (editing.value.address !== form.address || editing.value.port !== form.port));
    if (form.transport === 'ssh' && (!form.fingerprint.trim() || changedTarget)) {
      const observed = await api<{ fingerprint: string }>('/api/ssh/discover-host-key', 'POST', {
        address: form.address, port: form.port
      });
      if (!/^SHA256:[A-Za-z0-9+/]{43}=?$/.test(observed.fingerprint))
        throw new Error('服务器返回的主机指纹不合法，未保存配置。');
      await ElMessageBox.confirm(
        `首次连接 ${form.address}:${form.port}，检测到该服务器的 SSH 身份指纹：\n${observed.fingerprint}\n\n确认这是你要连接的服务器并信任它吗？以后指纹变化将自动拒绝连接。若担心网络被劫持，可先从云控制台核对。`,
        '首次连接 · 确认服务器身份',
        { type: 'warning', confirmButtonText: '信任并保存', cancelButtonText: '取消' }
      );
      form.fingerprint = observed.fingerprint;
    }
    const host = {
      _id: form._id, name: form.name, transport: form.transport,
      address: form.address, port: form.port, username: form.username,
      ...(form.transport === 'native' ? {} : usePassword ? { fingerprint: form.fingerprint?.trim() ?? '' }
        : { credentialId: form.credentialId, fingerprint: form.fingerprint?.trim() ?? '' }),
      platform: form.platform,
      roots: form.rootsText.split('\n').map(x => x.trim()).filter(Boolean),
      tags: form.tagsText.split(',').map(x => x.trim()).filter(Boolean),
      enabled: form.enabled, allowExec: form.allowExec
    };
    if (usePassword) {
      const endpoint = editing.value ? `/api/hosts/${editing.value._id}/with-password` : '/api/hosts/with-password';
      await api(endpoint, editing.value ? 'PUT' : 'POST', {
        host, password: sshPassword.value,
        ...(editing.value ? { expectedRevision: editing.value.revision } : {})
      });
    } else {
      await api(editing.value ? `/api/hosts/${editing.value._id}` : '/api/hosts',
        editing.value ? 'PUT' : 'POST',
        editing.value ? { host, expectedRevision: editing.value.revision } : host);
    }
    sshPassword.value = ''; dialog.value = false;
    emit('refresh'); void refreshAgentStatus().catch(() => undefined);
    ElMessage.success('主机配置已保存' + (usePassword ? '，SSH 密码已加密存储' : ''));
  } catch (e) {
    if (e === 'cancel' || e === 'close') return;
    error.value = hostFormError(e);
    // Keep the unsent password only in the open dialog after validation errors,
    // so the user can correct a typo. Closing the dialog always wipes it.
  }
  finally { busy.value = false; }
}
async function probe(host: Host) { try { await api(`/api/hosts/${host._id}/probe`, 'POST', {}); ElMessage.success(host.transport === 'native' ? '原生 Agent 在线并已响应' : 'SSH 身份认证与主机指纹校验成功'); } catch (e) { ElMessage.error((e as Error).message); } finally { emit('refresh'); void refreshAgentStatus().catch(() => undefined); } }
async function remove(host: Host) {
  try { await ElMessageBox.confirm(`只删除主机配置“${host.name}”，不删除远程服务器的数据。关联终端会断开。`, '删除主机配置', { type: 'warning' }); await api(`/api/hosts/${host._id}`, 'DELETE', { confirmation: host._id }); emit('refresh'); void refreshAgentStatus().catch(() => undefined); } catch (e) { if (e instanceof Error) ElMessage.error(e.message); }
}
</script>
<template>
  <div class="section-head"><div><h2>主机管理</h2><p>支持直接 SSH 和无公网 IP 的 Agent 主机。</p></div><div class="toolbar"><el-button plain @click="emit('open-help')">使用帮助</el-button><el-button v-if="state.user?.role === 'admin'" type="primary" @click="quickPairVisible = true">快速配对新设备</el-button><el-button v-if="state.user?.role === 'admin'" @click="open().catch(e => ElMessage.error(e.message))">手动添加主机</el-button></div></div>
  <el-table :data="hosts" stripe><el-table-column label="主机" min-width="180"><template #default="{row}"><strong>{{ row.name }}</strong><div class="hint">{{ row._id }}</div></template></el-table-column><el-table-column label="SSH 地址" min-width="180"><template #default="{row}">{{ row.username }}@{{ row.address }}:{{ row.port }}</template></el-table-column><el-table-column label="连接方式" min-width="140"><template #default="{row}"><el-tag>{{ row.transport === 'native' ? '原生 Agent' : row.transport === 'agent' ? 'SSH 隧道 Agent' : '直接 SSH' }}</el-tag><el-tag v-if="row.transport === 'agent' || row.transport === 'native'" :type="agentStatus[row._id]?.connected ? 'success' : 'info'">{{ agentStatus[row._id]?.connected ? '在线' : '离线' }}</el-tag></template></el-table-column><el-table-column label="最近检查" min-width="200"><template #default="{row}"><el-tag :type="row.lastProbe?.ok ? 'success' : 'info'">{{ row.lastProbe ? row.lastProbe.ok ? '校验成功' : '校验失败' : '未检查' }}</el-tag><div class="hint">{{ date(row.lastProbe?.at) }}</div></template></el-table-column><el-table-column label="策略" width="160"><template #default="{row}"><el-tag :type="row.enabled ? 'success' : 'info'">{{ row.enabled ? '启用' : '禁用' }}</el-tag> <el-tag v-if="row.allowExec" type="warning">允许终端</el-tag></template></el-table-column><el-table-column label="操作" min-width="220"><template #default="{row}"><el-button size="small" :disabled="!row.enabled" @click="probe(row)">检查连接</el-button><template v-if="state.user?.role === 'admin'"><el-button v-if="row.transport === 'agent' || row.transport === 'native'" size="small" type="primary" plain @click="issueEnrollment(row)">生成 Agent 激活码</el-button><el-button v-if="(row.transport === 'agent' || row.transport === 'native') && agentStatus[row._id]?.provisioned" size="small" type="warning" text @click="revokeAgent(row)">撤销 Agent</el-button><el-button size="small" @click="open(row).catch(e => ElMessage.error(e.message))">编辑</el-button><el-button size="small" type="danger" text @click="remove(row)">删除</el-button></template></template></el-table-column></el-table>
  <el-dialog v-model="dialog" :title="editing ? '编辑主机' : '添加主机'" width="680px" destroy-on-close @closed="sshPassword = ''"><el-alert v-if="error" :title="error" type="error" :closable="false" /><el-form label-position="top" @submit.prevent="save"><div class="form-grid"><el-form-item label="主机 ID"><el-input v-model="form._id" :disabled="!!editing" placeholder="host-01" /><p class="hint">已自动生成唯一 ID，也可以修改。仅允许英文字母、数字、下划线和连字符，不要填 IP 或中文名称。</p></el-form-item><el-form-item label="显示名称"><el-input v-model="form.name" /></el-form-item><el-form-item label="连接方式"><el-select v-model="form.transport" @change="transportChanged"><el-option label="直接 SSH（公网 IP / 内网 VPN / DDNS）" value="ssh" /><el-option label="原生 Agent（推荐：无需 SSH）" value="native" /><el-option label="Agent + SSH 隧道（旧版兼容）" value="agent" /></el-select></el-form-item><el-form-item label="地址"><el-input v-model="form.address" :disabled="form.transport !== 'ssh'" placeholder="例如：192.0.2.10 或 server.example.com" /><p v-if="form.transport === 'ssh'" class="hint">仅填写 IP 或域名，不要带 ssh://、用户名或 :22 端口。</p></el-form-item><el-form-item label="SSH 端口"><el-input-number v-model="form.port" :min="1" :max="65535" /></el-form-item><el-form-item label="登录账号"><el-input v-model="form.username" /></el-form-item><el-form-item label="操作系统"><el-select v-model="form.platform"><el-option label="Linux / POSIX" value="linux" /><el-option label="macOS Remote Login" value="macos" /><el-option label="Windows OpenSSH" value="windows" /></el-select></el-form-item></div><el-alert v-if="form.transport !== 'ssh'" :title="form.transport === 'native' ? '原生 Agent 不需要 SSH。保存后生成激活码，并在设备上运行原生 Agent。' : '旧版隧道 Agent 仍需本机 OpenSSH 和指纹。'" type="info" :closable="false" /><el-form-item v-if="form.transport === 'ssh'" label="SSH 认证方式"><el-radio-group v-model="sshAuthMode" @change="sshPassword = ''"><el-radio-button value="saved">已保存凭据（密钥或密码）</el-radio-button><el-radio-button value="password">直接输入 SSH 密码</el-radio-button></el-radio-group></el-form-item><el-form-item v-if="form.transport === 'ssh' && sshAuthMode === 'password'" label="SSH 登录密码"><el-input v-model="sshPassword" type="password" autocomplete="new-password" show-password maxlength="4096" placeholder="输入目标服务器的 SSH 登录密码" /><p class="hint">保存时会创建新的 AES-256-GCM 加密密码凭据并自动绑定主机；后台不会回显密码。编辑主机时换用新密码，旧凭据仍保留以免影响其他主机。</p></el-form-item><el-form-item v-if="form.transport === 'agent' || (form.transport === 'ssh' && sshAuthMode === 'saved')" label="SSH 凭据"><el-select v-model="form.credentialId" placeholder="选择已保存的 SSH 密钥或密码"><el-option v-for="c in credentials" :key="c._id" :label="`${c.kind === 'password' ? '密码' : '密钥'} · ${c.name}`" :value="c._id" /></el-select></el-form-item><el-form-item v-if="form.transport === 'agent'" label="可信主机指纹（SHA256:…）"><el-input v-model="form.fingerprint" placeholder="SHA256:..." /><p class="hint">旧版隧道 Agent 仍需可信主机指纹。</p></el-form-item><el-collapse v-if="form.transport === 'ssh'"><el-collapse-item title="高级设置：SSH 主机指纹（默认自动识别，无需填写）" name="fingerprint"><el-form-item label="可信主机指纹（SHA256:…）"><el-input v-model="form.fingerprint" placeholder="留空将自动识别并在首次连接时确认" /><p class="hint">通常留空即可。首次连接仅询问是否信任这台服务器，以后指纹变化将拒绝连接；也可以手动填写经独立验证的主机指纹。</p></el-form-item></el-collapse-item></el-collapse><el-form-item label="允许的 SFTP 根目录（每行一个）"><el-input v-model="form.rootsText" type="textarea" :rows="3" /><p class="hint">Linux 例子：/home/agent 或 /root；Windows 例子：/C:/Users/agent。必须以 / 开头。</p></el-form-item><el-form-item label="标签（逗号分隔）"><el-input v-model="form.tagsText" /></el-form-item><div class="toolbar"><el-checkbox v-model="form.enabled">启用主机</el-checkbox><el-checkbox v-model="form.allowExec">明确允许终端执行</el-checkbox></div><el-alert v-if="form.allowExec" title="Shell 可访问该操作系统账号拥有权限的全部资源，文件根目录不是 Shell 沙箱。" type="warning" :closable="false" /></el-form><template #footer><el-button @click="dialog = false">取消</el-button><el-button type="primary" :loading="busy" @click="save">保存</el-button></template></el-dialog>
  <el-dialog v-model="enrollmentDialog" title="Agent 一次性激活码" width="660px" destroy-on-close @closed="enrollmentCode = ''">
    <el-alert title="激活码仅显示一次，15 分钟内有效。请安全地保存到目标主机的受保护文件中，勿通过聊天发送。" type="warning" :closable="false" />
    <p>主机 ID：<code>{{ enrollmentHost }}</code></p>
    <p>有效期至：{{ date(enrollmentExpiresAt) }}</p>
    <el-input :model-value="enrollmentCode" type="textarea" :rows="2" readonly />
    <p class="hint">目标主机安装 Node.js 22+ 和 OpenSSH Server，运行仓库中的 agent/remote-commander-agent.mjs；设置 RCM_CONTROLLER_URL、RCM_HOST_ID 和 RCM_ENROLLMENT_TOKEN_FILE。</p>
    <p class="hint">完整教程：仓库 docs/AGENT_MODE.md</p>
    <template #footer><el-button type="primary" @click="enrollmentDialog = false">我已安全保存</el-button></template>
  </el-dialog>
  <QuickPairDialog v-model="quickPairVisible" @created-host="emit('refresh')" />
</template>
