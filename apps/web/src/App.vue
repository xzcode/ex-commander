<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, reactive, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { t, locale, languagePreference, elementLocale } from './locale';
import HostsPage from './pages/HostsPage.vue';
import HostsHelpPage from './pages/HostsHelpPage.vue';
import TerminalPage from './pages/TerminalPage.vue';
import FilesPage from './pages/FilesPage.vue';
import SearchPage from './pages/SearchPage.vue';
import AccessPage from './pages/AccessPage.vue';
import CredentialsPage from './pages/CredentialsPage.vue';
import UsersPage from './pages/UsersPage.vue';
import GrantPicker from './components/GrantPicker.vue';
import { api, tool, state, date, type Host, type Grant, type Capability } from './api';
const pageFromHash = () => location.hash.replace(/^#\/?/, '').split('?')[0] || 'overview';
const uploadLimitGb = ref(5);
type AttachmentPolicy = { allowedDomains: string[]; requireHttps: boolean; followRedirects: boolean; allowCrossOriginRedirects: boolean; maxRedirects: number };
const attachmentDomains = ref('');
const attachmentOptions = reactive({ requireHttps: true, followRedirects: true, allowCrossOriginRedirects: true, maxRedirects: 5 });
function loadAttachmentPolicy(policy: AttachmentPolicy) {
  attachmentDomains.value = policy.allowedDomains.join('\n');
  attachmentOptions.requireHttps = policy.requireHttps;
  attachmentOptions.followRedirects = policy.followRedirects;
  attachmentOptions.allowCrossOriginRedirects = policy.allowCrossOriginRedirects;
  attachmentOptions.maxRedirects = policy.maxRedirects;
}
const page = ref(pageFromHash()), hosts = ref<Host[]>([]), hostId = ref(''), error = ref(''), loading = ref(true), busy = ref(false), jobs = ref<any[]>([]), audit = ref<any[]>([]), auditOffset = ref(0), settings = ref<any>(null), consent = ref<any>(null), consentGrants = ref<Grant[]>([]), consentMode = ref<'snapshot' | 'dynamic_all'>('snapshot'), consentDynamicCapabilities = ref<Capability[]>([]), pendingSession = ref('');
const loginForm = reactive({ username: 'admin', password: '' }), passwordForm = reactive({ oldPassword: '', newPassword: '' });
const admin = computed(() => state.user?.role === 'admin'), host = computed(() => hosts.value.find(h => h._id === hostId.value));
const navigation = computed(() => [
  ['overview',t('总览')], ['hosts',t('主机管理')], ['terminal',t('远程终端')], ['files',t('文件工作区')], ['search',t('代码搜索')], ['tasks',t('任务中心')], ['access',t('MCP 接入')],
  ...(admin.value ? [['credentials',t('SSH 凭据')], ['users',t('用户权限')]] : []), ['audit',t('审计记录')], ...(admin.value ? [['settings',t('系统与迁移')]] : []), ['profile',t('个人中心')]
]);
const title = computed(() => page.value === 'consent' ? t('客户端授权') : page.value === 'hosts-help' ? t('主机管理 / 使用帮助') : navigation.value.find(n => n[0] === page.value)?.[1] ?? 'EX Commander');
const backupInstructions = {
  en: 'bash scripts/backup.sh\n# Transfer the encrypted backup, master key and deployment configuration separately.\n# Store the backup passphrase independently.\nbash scripts/restore.sh backups/your-backup.rcmb\n# Verify the restored configuration before leaving maintenance mode.',
  zh: 'bash scripts/backup.sh\n# 将加密备份、secrets/master_key 与部署配置分别安全转移到新主机。\n# 备份口令独立保管，不应和备份存放在同一个公开位置。\nbash scripts/restore.sh backups/your-backup.rcmb\n# 恢复后维护模式仍保持启用，验证配置后手动解除。'
};
const endpoint = `${location.origin}/mcp`;
async function run(fn: () => Promise<void>) { busy.value = true; error.value = ''; try { await fn(); } catch (e) { error.value = (e as Error).message; } finally { busy.value = false; } }
async function loadHosts() { hosts.value = await api('/api/hosts'); if (!hosts.value.some(h => h._id === hostId.value)) hostId.value = hosts.value.find(h => h.enabled)?._id ?? hosts.value[0]?._id ?? ''; }
async function refresh() {
  if (!state.user) return; await loadHosts();
  if (['overview', 'tasks'].includes(page.value)) jobs.value = await api('/api/jobs');
  if (['overview', 'audit'].includes(page.value)) audit.value = await api(`/api/audit?offset=${auditOffset.value}&length=50`);
  if (page.value === 'settings' && admin.value) { settings.value = await api('/api/settings'); uploadLimitGb.value = settings.value.maxUploadBytes / 1e9; loadAttachmentPolicy(settings.value.attachmentPolicy); }
  if (page.value === 'consent') {
    const id = new URLSearchParams(location.hash.split('?')[1] ?? '').get('id'); if (!id) throw new Error(t('缺少授权请求编号')); consent.value = await api(`/api/oauth/requests/${encodeURIComponent(id)}`); consentGrants.value = []; consentMode.value = 'snapshot'; consentDynamicCapabilities.value = consent.value.scopes.includes('read') ? ['read'] : [consent.value.scopes[0]];
  }
}
function navigate(next: string) { if (state.dirty && !window.confirm(t('文件尚未保存，确定离开吗？'))) return; state.dirty = false; location.hash = `/${next}`; }
function hashChanged() {
  const next = pageFromHash();
  if (state.dirty && next !== page.value && !window.confirm(t('文件尚未保存，确定离开吗？'))) { location.hash = `/${page.value}`; return; }
  state.dirty = false; page.value = next; error.value = ''; auditOffset.value = 0; void run(refresh);
}
function changeHost(value: string) { if (state.dirty && !window.confirm(t('文件尚未保存，确定切换主机吗？'))) return; state.dirty = false; hostId.value = value; }
async function login() { await run(async () => { const result = await api('/api/login', 'POST', loginForm); state.user = result.user; state.csrf = result.csrf; loginForm.password = ''; await refresh(); }); }
async function logout() { await run(async () => { if (state.dirty && !window.confirm(t('放弃未保存的修改并退出？'))) return; await api('/api/logout', 'POST', {}); state.user = null; state.csrf = ''; state.dirty = false; }); }
async function attachJob(id: string) { await run(async () => { const result = await tool('attach_job', { job_id: id }); pendingSession.value = result.session_id; navigate('terminal'); }); }
async function saveFileTransferLimit() { await run(async () => {
  const maxUploadBytes = Math.round(uploadLimitGb.value * 1e9);
  if (!Number.isSafeInteger(maxUploadBytes) || maxUploadBytes < 1 || maxUploadBytes >= Number.MAX_SAFE_INTEGER) throw new Error(t('请输入有效的单文件大小上限'));
  await api('/api/settings/file-transfer', 'PUT', { maxUploadBytes }); await refresh();
}); }
async function saveAttachmentPolicy() {
  await run(async () => {
    const policy = { allowedDomains: [...new Set(attachmentDomains.value.split(/\r?\n/).map(s => s.trim().toLowerCase()).filter(Boolean))], ...attachmentOptions };
    if (!policy.requireHttps) {
      try { await ElMessageBox.confirm(t('允许明文 HTTP 可能泄露临时签名文件链接。确认保存此设置？'), t('附件传输安全'), { type: 'warning', confirmButtonText: t('确定'), cancelButtonText: t('取消') }); }
      catch { return; }
    }
    const result = await api('/api/settings/attachment-provider', 'PUT', policy);
    settings.value.attachmentPolicy = result.attachmentPolicy;
    loadAttachmentPolicy(result.attachmentPolicy);
    ElMessage.success(t('附件来源配置已保存，新请求立即生效'));
  });
}
async function maintenance(value: string | number | boolean) { await run(async () => { const enabled = Boolean(value); await ElMessageBox.confirm(enabled ? t('进入维护状态会断开终端连接并禁止新的远程操作。继续吗？') : t('恢复远程操作？'), t('维护模式'), { type: 'warning', confirmButtonText: t('确定'), cancelButtonText: t('取消') }); await api('/api/settings/maintenance', 'PUT', { enabled }); await refresh(); }); }
async function changePassword() { await run(async () => { await api('/api/password', 'POST', passwordForm); passwordForm.oldPassword = ''; passwordForm.newPassword = ''; state.user = null; state.csrf = ''; }); }
async function authorize(approve: boolean) {
  const dynamic = approve && consentMode.value === 'dynamic_all' && admin.value;
  if (dynamic) {
    if (!consentDynamicCapabilities.value.length) return;
    try {
      await ElMessageBox.confirm(
        consentDynamicCapabilities.value.includes('exec')
          ? t('此 OAuth 客户端将持续获得当前与未来新增服务器的所选权限。只要新主机开启终端执行，它就可以操作该主机的系统账号。确认动态授权？')
          : t('此 OAuth 客户端将自动访问当前和未来新增的服务器（仅限本次请求的权限）。确认动态授权？'),
        t('确认 OAuth 动态授权'),
        { type: 'warning', confirmButtonText: t('确认授权'), cancelButtonText: t('取消') }
      );
    } catch { return; }
  }
  await run(async () => {
    const body = !approve ? {} : dynamic
      ? { authorizationMode: 'dynamic_all', dynamicCapabilities: consentDynamicCapabilities.value }
      : { authorizationMode: 'snapshot', grants: consentGrants.value };
    const result = await api(`/api/oauth/requests/${consent.value.id}/${approve ? 'approve' : 'deny'}`, 'POST', body);
    location.assign(result.redirect);
  });
}
function beforeUnload(event: BeforeUnloadEvent) { if (state.dirty) { event.preventDefault(); event.returnValue = ''; } }
onMounted(async () => {
  window.addEventListener('hashchange', hashChanged); window.addEventListener('beforeunload', beforeUnload);
  try { const result = await api('/api/me'); state.user = result.user; state.csrf = result.csrf; await refresh(); } catch (e) { if (state.user) error.value = (e as Error).message; } finally { loading.value = false; }
});
onBeforeUnmount(() => { window.removeEventListener('hashchange', hashChanged); window.removeEventListener('beforeunload', beforeUnload); });
watch(() => state.user, value => { if (!value) { hosts.value = []; jobs.value = []; audit.value = []; } });
</script>
<template>
  <el-config-provider :locale="elementLocale">
  <div v-if="loading" class="loading-screen">{{ t('正在连接 EX Commander…') }}</div>
  <div v-else-if="!state.user" class="login-screen"><div class="login-card"><div class="login-brand"><h1>EX Commander</h1><select v-model="languagePreference" class="language-select" aria-label="Language / 语言" data-testid="language-preference"><option value="auto">Auto / 跟随浏览器</option><option value="en">English</option><option value="zh-CN">简体中文</option></select></div><p class="muted">{{ t('你的远程开发与主机控制台') }}</p><el-alert v-if="error" :title="error" type="error" :closable="false" /><el-form label-position="top" @submit.prevent="login"><el-form-item :label="t('用户名')"><el-input v-model="loginForm.username" autocomplete="username" size="large" /></el-form-item><el-form-item :label="t('密码')"><el-input v-model="loginForm.password" type="password" autocomplete="current-password" show-password size="large" /></el-form-item><el-button type="primary" native-type="submit" :loading="busy" size="large" style="width:100%">{{ t('登录控制台') }}</el-button></el-form><p class="hint">{{ t('首次登录密码由部署管理员生成，没有通用默认密码。') }}</p></div></div>
  <div v-else class="app-layout"><aside class="sidebar"><div class="brand"><div class="brand-wordmark">EX Commander</div></div><div class="nav-label">WORKSPACE</div><nav><button v-for="[key,label] in navigation" :key="key" :class="{active:page === key || (page === 'hosts-help' && key === 'hosts')}" @click="navigate(key)">{{ label }}</button></nav><div class="sidebar-footer"><span class="status-dot"></span> Self-hosted · v0.1.0</div></aside><div class="workspace"><header class="topbar"><div><span class="breadcrumb">{{ t('控制台 / ') }}</span><strong>{{ title }}</strong></div><div class="toolbar"><select v-model="languagePreference" class="language-select" aria-label="Language / 语言" data-testid="language-preference"><option value="auto">Auto / 跟随浏览器</option><option value="en">English</option><option value="zh-CN">简体中文</option></select><el-select :model-value="hostId" :placeholder="t('选择工作主机')" style="width:240px" @change="changeHost"><el-option v-for="h in hosts" :key="h._id" :value="h._id" :label="h.name" /></el-select><span class="user-label">{{ state.user.username }}</span><el-button text @click="logout">{{ t('退出') }}</el-button></div></header><main><p v-if="locale === 'en' && ['hosts','hosts-help','terminal','files','search','access','credentials','users'].includes(page)" class="locale-note">Some feature-specific labels and dialogs are still being translated.</p><el-alert v-if="error"  :title="error" type="error" :closable="true" @close="error = ''" />
    <template v-if="page === 'overview'"><div class="section-head"><div><p class="eyebrow">YOUR REMOTE WORKSPACE</p><h1>{{ t('欢迎回来，') }}{{ state.user.username }}</h1><p>{{ t('通过浏览器或 MCP 管理同一组授权主机。') }}</p></div><el-button :loading="busy" @click="run(refresh)">{{ t('刷新数据') }}</el-button></div><div class="stats"><div class="stat"><span>{{ t('可见主机') }}</span><strong>{{ hosts.length }}</strong><small>{{ t('按账号权限过滤') }}</small></div><div class="stat"><span>{{ t('最近校验成功') }}</span><strong>{{ hosts.filter(h => h.lastProbe?.ok).length }}</strong><small>{{ t('历史检查结果，不代表实时在线') }}</small></div><div class="stat"><span>{{ t('启用终端执行') }}</span><strong>{{ hosts.filter(h => h.enabled && h.allowExec).length }}</strong><small>{{ t('需额外的账号执行授权') }}</small></div><div class="stat"><span>{{ t('最近任务记录') }}</span><strong>{{ jobs.length }}</strong><small>{{ t('最多显示最近 50 条') }}</small></div></div><div class="panel"><h3>{{ t('主机工作区') }}</h3><el-empty v-if="!hosts.length" :description="t('尚未添加主机。先保存 SSH 凭据，再添加服务器。')"><el-button v-if="admin" type="primary" @click="navigate('credentials')">{{ t('添加凭据') }}</el-button></el-empty><div v-else class="host-cards"><button v-for="h in hosts" :key="h._id" class="host-card" @click="changeHost(h._id); navigate('files')"><div><strong>{{ h.name }}</strong><el-tag size="small">{{ h.platform }}</el-tag></div><code>{{ h.username }}@{{ h.address }}</code><p>{{ t('根目录：') }}{{ h.roots.join(', ') }}</p><small>{{ date(h.lastProbe?.at) }}</small></button></div></div><div class="panel"><h3>{{ t('最近操作') }}</h3><el-table :data="audit.slice(0,8)"><el-table-column :label="t('时间')" min-width="180"><template #default="{row}">{{ date(row.at) }}</template></el-table-column><el-table-column prop="username" :label="t('用户')" /><el-table-column prop="action" :label="t('操作')" min-width="180" /><el-table-column prop="outcome" :label="t('结果')" /></el-table></div></template>
    <HostsPage v-else-if="page === 'hosts'" :hosts="hosts" @refresh="run(loadHosts)" @open-help="navigate('hosts-help')" />
    <HostsHelpPage v-else-if="page === 'hosts-help'" @back="navigate('hosts')" @quick-pair="navigate('hosts?pair=1')" />
    <TerminalPage v-else-if="page === 'terminal'" :host="host" :initial-session="pendingSession" />
    <FilesPage v-else-if="page === 'files'" :host="host" />
    <SearchPage v-else-if="page === 'search'" :host="host" />
    <AccessPage v-else-if="page === 'access'" :hosts="hosts" />
    <CredentialsPage v-else-if="page === 'credentials' && admin" />
    <UsersPage v-else-if="page === 'users' && admin" :hosts="hosts" />
    <template v-else-if="page === 'tasks'"><div class="section-head"><div><h2>{{ t('任务中心') }}</h2><p>{{ t('状态表示控制器会话状态。持久 tmux 任务在连接断开后仍可能继续运行。') }}</p></div><el-button @click="run(refresh)">{{ t('刷新') }}</el-button></div><el-table :data="jobs" stripe><el-table-column prop="hostId" :label="t('主机')" /><el-table-column :label="t('任务 ID')" min-width="250"><template #default="{row}"><code>{{ row._id }}</code></template></el-table-column><el-table-column prop="state" :label="t('会话状态')" /><el-table-column :label="t('创建时间')" min-width="180"><template #default="{row}">{{ date(row.createdAt) }}</template></el-table-column><el-table-column :label="t('持久任务')" min-width="200"><template #default="{row}"><code>{{ row.durableName || t('普通会话') }}</code></template></el-table-column><el-table-column :label="t('操作')" width="110"><template #default="{row}"><el-button text type="primary" :disabled="!row.durableName || row.owner !== state.user?._id + ':web'" @click="attachJob(row._id)">{{ t('重新附着') }}</el-button></template></el-table-column></el-table><p class="hint">{{ t('MCP 客户端的任务由原客户端令牌管理，Web 不会自动接管它的终端。') }}</p></template>
    <template v-else-if="page === 'audit'"><div class="section-head"><div><h2>{{ t('审计记录') }}</h2><p>{{ t('记录操作者、目标、动作与结果；不保存原始命令、终端输入、文件内容或凭据。') }}</p></div><el-button @click="run(refresh)">{{ t('刷新') }}</el-button></div><el-table :data="audit" stripe><el-table-column :label="t('时间')" min-width="180"><template #default="{row}">{{ date(row.at) }}</template></el-table-column><el-table-column prop="username" :label="t('用户')" width="110" /><el-table-column prop="channel" :label="t('渠道')" width="80" /><el-table-column prop="action" :label="t('动作')" min-width="180" /><el-table-column :label="t('目标')" min-width="210"><template #default="{row}">{{ row.target?.hostId }} {{ row.target?.path }}</template></el-table-column><el-table-column prop="outcome" :label="t('结果')" width="100" /><el-table-column prop="durationMs" :label="t('耗时 ms')" width="100" /></el-table><div class="toolbar"><el-button :disabled="auditOffset === 0" @click="auditOffset = Math.max(0, auditOffset - 50); run(refresh)">{{ t('上一页') }}</el-button><span>{{ locale === 'en' ? 'Page ' + (Math.floor(auditOffset/50)+1) : '第 ' + (Math.floor(auditOffset/50)+1) + ' 页' }}</span><el-button :disabled="audit.length < 50" @click="auditOffset += 50; run(refresh)">{{ t('下一页') }}</el-button></div></template>
    <template v-else-if="page === 'settings' && admin"><div class="section-head"><div><h2>{{ t('系统与迁移') }}</h2><p>{{ t('配置与业务数据持久化到 MongoDB；密钥文件独立保存。') }}</p></div></div><div v-if="settings" class="panel"><el-descriptions :column="1" border><el-descriptions-item :label="t('版本')">{{ settings.version }}</el-descriptions-item><el-descriptions-item :label="t('MCP 地址')"><code>{{ settings.endpoint }}</code></el-descriptions-item><el-descriptions-item :label="t('数据库结构版本')">{{ settings.schemaVersion }}</el-descriptions-item><el-descriptions-item :label="t('加密主密钥指纹')">{{ settings.keyFingerprint }}{{ t('（不是密钥）') }}</el-descriptions-item><el-descriptions-item :label="t('动态 OAuth 回调域名')">{{ settings.oauthRegistrationHosts.join(', ') || t('动态注册未启用') }}</el-descriptions-item><el-descriptions-item :label="t('维护模式')"><el-switch :model-value="settings.maintenance" @change="maintenance" /></el-descriptions-item><el-descriptions-item :label="t('单文件上传上限')"><div class="toolbar"><el-input-number v-model="uploadLimitGb" :min="0.001" :max="9007199" :step="0.5" :precision="3" /><span>{{ t('GB（十进制）') }}</span><el-button type="primary" :loading="busy" @click="saveFileTransferLimit">{{ t('保存配置') }}</el-button></div><p class="hint">{{ t('默认 5 GB；网页与 MCP 共用，保存后立即生效。') }}</p></el-descriptions-item></el-descriptions></div>
    <div v-if="settings" class="panel" data-testid="attachment-provider-settings">
      <div class="section-head"><div><h3>{{ t('附件下载来源与安全策略') }}</h3><p>{{ t('适用于 MCP 文件引用上传；配置保存后对新请求立即生效。') }}</p></div></div>
      <el-form label-position="top">
        <el-form-item :label="t('可信域名白名单')">
          <el-input v-model="attachmentDomains" type="textarea" :rows="10" data-testid="attachment-domain-whitelist" :placeholder="t('每行一个域名或通配规则')" />
          <p class="hint">{{ t('每行一个域名。支持 *.blob.core.windows.net、*.s3.*.amazonaws.com、oss-*.aliyuncs.com 等；可增删默认平台或自有域名。空列表拒绝所有附件来源。') }}</p>
        </el-form-item>
        <el-form-item :label="t('强制 HTTPS')"><el-switch v-model="attachmentOptions.requireHttps" data-testid="attachment-require-https" /><span class="hint" style="margin-left:12px">{{ t('关闭后允许 HTTP（80 端口），不建议用于签名链接。') }}</span></el-form-item>
        <el-form-item :label="t('允许重定向')"><el-switch v-model="attachmentOptions.followRedirects" data-testid="attachment-follow-redirects" /></el-form-item>
        <el-form-item :label="t('允许跨来源重定向')"><el-switch v-model="attachmentOptions.allowCrossOriginRedirects" :disabled="!attachmentOptions.followRedirects" /><span class="hint" style="margin-left:12px">{{ t('开启后可跳转到白名单中的其他存储平台。') }}</span></el-form-item>
        <el-form-item :label="t('最多重定向次数')"><el-input-number v-model="attachmentOptions.maxRedirects" :min="0" :max="10" :disabled="!attachmentOptions.followRedirects" /></el-form-item>
      </el-form>
      <el-alert type="info" :closable="false" :title="t('无论怎样设置，每次连接仍检查白名单、公网 IPv4 和 DNS 绑定；不转发浏览器凭据，不允许内网或元数据地址访问。')" />
      <div class="toolbar" style="margin-top:12px"><el-button :disabled="busy" @click="loadAttachmentPolicy(settings.defaultAttachmentPolicy)">{{ t('恢复默认规则') }}</el-button><el-button type="primary" :loading="busy" @click="saveAttachmentPolicy">{{ t('保存附件策略') }}</el-button></div>
    </div><div class="panel"><h3>{{ t('备份与服务器迁移') }}</h3><p>{{ t('先进入维护模式并停止控制器，再执行加密离线备份。普通终端不能迁移；远端 tmux 任务可以重新附着。') }}</p><pre>{{ locale === 'en' ? backupInstructions.en : backupInstructions.zh }}</pre><p class="hint">{{ t('备份不包含被控服务器上的应用文件或数据库。迁移时不要同时运行两个连接同一数据库的控制器。') }}</p><h3>{{ t('接入地址') }}</h3><code>{{ endpoint }}</code></div></template>
    <template v-else-if="page === 'profile'"><div class="section-head"><div><h2>{{ t('个人中心') }}</h2><p>{{ t('修改密码会撤销本账号所有登录、MCP 令牌和终端连接。') }}</p></div></div><div class="panel narrow"><el-form label-position="top" @submit.prevent="changePassword"><el-form-item :label="t('当前密码')"><el-input v-model="passwordForm.oldPassword" type="password" autocomplete="current-password" /></el-form-item><el-form-item :label="t('新密码（14–256 位）')"><el-input v-model="passwordForm.newPassword" type="password" autocomplete="new-password" /></el-form-item><el-button type="primary" :loading="busy" @click="changePassword">{{ t('更新密码并重新登录') }}</el-button></el-form></div></template>
    <template v-else-if="page === 'consent'"><div class="panel consent"><h1>{{ t('授权 MCP 客户端') }}</h1><template v-if="consent"><h3>{{ consent.clientName }}</h3><p>{{ t('回调地址：') }}<code>{{ consent.redirectUri }}</code></p><p>{{ t('请求的能力：') }}{{ consent.scopes.join(', ') }}</p><el-alert :title="t('仅选择这个客户端确实需要访问的主机与能力。授予终端执行等同于授权远程账号执行命令。')" type="warning" :closable="false" /><div v-if="admin" class="toolbar">
      <strong>{{ t('服务器授权模式') }}</strong>
      <el-radio-group v-model="consentMode">
        <el-radio-button value="snapshot">{{ t('当前服务器（静态）') }}</el-radio-button>
        <el-radio-button value="dynamic_all">{{ t('全部服务器（动态，包含未来新增）') }}</el-radio-button>
      </el-radio-group>
    </div>
    <template v-if="consentMode === 'snapshot' || !admin">
      <GrantPicker v-model="consentGrants" :hosts="hosts" :scopes="consent.scopes as Capability[]" bulk />
    </template>
    <template v-else>
      <el-alert :title="t('这会授予 OAuth 客户端未来新增服务器的相同权限；只供可信客户端使用。')" type="warning" :closable="false" />
      <el-checkbox-group v-model="consentDynamicCapabilities" class="toolbar">
        <el-checkbox v-for="scope in consent.scopes" :key="scope" :value="scope">
          {{ { read: t('读取'), write: t('写入'), exec: t('终端执行') }[scope as Capability] }}
        </el-checkbox>
      </el-checkbox-group>
    </template>
    <div class="toolbar"><el-button type="primary" :disabled="consentMode === 'dynamic_all' && admin ? !consentDynamicCapabilities.length : !consentGrants.length" :loading="busy" @click="authorize(true)">{{ t('允许所选权限') }}</el-button><el-button @click="authorize(false)">{{ t('拒绝') }}</el-button></div></template></div></template>
    <el-empty v-else :description="t('此页面不存在或当前账号没有权限')" />
  </main></div></div>
  </el-config-provider>
</template>
