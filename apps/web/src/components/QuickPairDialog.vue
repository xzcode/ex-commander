<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { api } from '../api';

type Pairing = {
  id: string; label: string; hostId: string;
  state: 'invited' | 'requested' | 'approving' | 'approved' | 'completed' | 'rejected' | 'expired';
  createdAt: string; expiresAt: string; approvedAt?: string;
  device?: { name: string; platform: string; username: string; sshPort: number; fingerprint: string; root: string };
};
const props = defineProps<{ modelValue: boolean }>();
const emit = defineEmits<{ 'update:modelValue': [value: boolean]; 'created-host': [] }>();
const visible = computed({ get: () => props.modelValue, set: value => emit('update:modelValue', value) });
const name = ref('我的新电脑');
const rows = ref<Pairing[]>([]);
const invite = ref('');
const busy = ref(false), error = ref('');
const expiry = ref('');
const installPlatform = ref<'unix' | 'linux-root-once' | 'windows'>('unix');
const autostartPlatform = ref<'macos' | 'linux' | 'linux-sudo' | 'linux-root' | 'windows'>('macos');
const autostartCommand = (action: 'install' | 'status' | 'remove') =>
  autostartPlatform.value === 'windows'
    ? `& ([scriptblock]::Create((irm -ErrorAction Stop '${controllerOrigin}/agent/autostart.ps1'))) -Action '${action}'`
    : autostartPlatform.value === 'linux-root'
      ? `curl -fsSLo rcm-autostart-root.sh ${controllerOrigin}/agent/autostart-root.sh && bash rcm-autostart-root.sh ${action}`
      : `curl -fsSLo rcm-autostart.sh ${controllerOrigin}/agent/autostart.sh && bash rcm-autostart.sh ${autostartPlatform.value === 'linux-sudo' && action === 'install' ? 'install-sudo' : action}`;

const inviteCode = computed(() => invite.value.split('#')[1] ?? '');
const controllerOrigin = window.location.origin;
const nativeUpgradeCommand = `curl -fsSLo rcm-upgrade.sh ${controllerOrigin}/agent/upgrade.sh && bash rcm-upgrade.sh ${controllerOrigin}`;
const rootOnceCommand = `sudo bash -c 'set -euo pipefail; f=$(mktemp /tmp/rcm-root.XXXXXXXX); trap "rm -f -- $f" EXIT; curl -fsSLo "$f" ${controllerOrigin}/agent/bootstrap.sh; bash "$f" ${controllerOrigin} --linux-root-once'`;
const setupCommand = computed(() => installPlatform.value === 'unix'
  ? `curl -fsSLo rcm-bootstrap.sh ${controllerOrigin}/agent/bootstrap.sh && bash rcm-bootstrap.sh ${controllerOrigin}`
  : installPlatform.value === 'linux-root-once' ? rootOnceCommand
    : `& ([scriptblock]::Create((irm -ErrorAction Stop '${controllerOrigin}/agent/bootstrap.ps1'))) -ControllerUrl '${controllerOrigin}'`);
async function copyValue(value: string, success: string) {
  try { await navigator.clipboard.writeText(value); ElMessage.success(success); }
  catch { ElMessage.warning('复制失败，请手动选择文本'); }
}

let interval: ReturnType<typeof setInterval> | undefined;

async function refresh() {
  if (!props.modelValue) return;
  try { rows.value = await api<Pairing[]>('/api/pairings'); }
  catch (e) { error.value = (e as Error).message; }
}
watch(() => props.modelValue, opened => {
  if (interval) clearInterval(interval);
  if (opened) { void refresh(); interval = setInterval(() => { void refresh(); }, 3500); }
  else { interval = undefined; invite.value = ''; error.value = ''; }
}, { immediate: true });
onBeforeUnmount(() => { if (interval) clearInterval(interval); });
async function create() {
  busy.value = true; error.value = '';
  try {
    const result = await api<{ invitationUrl: string; expiresAt: string }>('/api/pairings', 'POST', { name: name.value });
    invite.value = result.invitationUrl; expiry.value = result.expiresAt; installPlatform.value = 'unix';
    ElMessage.success('配对链接已创建。15 分钟内有效。');
    await refresh();
  } catch (e) { error.value = (e as Error).message; }
  finally { busy.value = false; }
}
async function copy() {
  if (invite.value) await copyValue(invite.value, '接入链接已复制');
}
async function approve(p: Pairing) {
  if (!p.device) return;
  try {
    const message = '请核对目标设备终端显示的 6 位数字。设备：' + p.device.name +
      '，账号：' + p.device.username + '，操作系统：' + p.device.platform +
      '。批准后允许控制中心通过原生 Agent 管理此设备的授权目录；无需 SSH，终端执行默认关闭。';
    const { value } = await ElMessageBox.prompt(message, '批准配对：' + p.label, {
      confirmButtonText: '验证并批准', cancelButtonText: '取消',
      inputPlaceholder: '设备端显示的 6 位数字', inputPattern: /^\d{6}$/,
      inputErrorMessage: '请输入目标设备显示的 6 位数字', type: 'warning'
    });
    await api('/api/pairings/' + p.id + '/approve', 'POST', { verificationCode: value });
    ElMessage.success('已创建 Agent 主机，等待设备自动上线');
    emit('created-host');
    await refresh();
  } catch (e) { if ((e as Error).message !== 'cancel') ElMessage.error((e as Error).message); }
}
async function reject(p: Pairing) {
  try {
    await ElMessageBox.confirm('作废这条配对链接？目标设备将不能再使用它。', '拒绝配对', { type: 'warning' });
    await api('/api/pairings/' + p.id + '/reject', 'POST', {});
    ElMessage.success('配对请求已拒绝');
    await refresh();
  } catch (e) { if ((e as Error).message !== 'cancel') ElMessage.error((e as Error).message); }
}
const label = (v: Pairing['state']) => ({
  invited:'等待设备打开链接', requested:'待管理员核对', approving:'正在创建主机',
  approved:'等待设备领取凭据', completed:'配对完成', rejected:'已拒绝', expired:'已过期'
}[v]);
</script>
<template>
  <el-dialog v-model="visible" title="快速配对 · 无公网 IP 主机" width="790px" destroy-on-close>
    <p class="hint">生成一个限时邀请链接，在目标电脑打开；安装 Agent 后由管理员核对设备验证码。无需公网 IP，也不需要开放入站 SSH 端口。</p>
    <el-alert v-if="error" :title="error" type="error" :closable="false" />
    <div class="toolbar">
      <el-input v-model="name" placeholder="给新设备取个名字" class="grow" maxlength="80" />
      <el-button type="primary" :loading="busy" @click="create">生成一次性接入链接</el-button>
    </div>
    <div v-if="invite" class="panel quick-pair-setup">
      <h3>1. 在目标电脑打开终端，运行一条命令</h3>
      <div class="toolbar">
        <el-button :type="installPlatform === 'unix' ? 'primary' : ''" @click="installPlatform = 'unix'">macOS / Linux</el-button>
        <el-button :type="installPlatform === 'linux-root-once' ? 'danger' : ''" @click="installPlatform = 'linux-root-once'">Linux sudo 一次接入（root）</el-button>
        <el-button :type="installPlatform === 'windows' ? 'primary' : ''" @click="installPlatform = 'windows'">Windows PowerShell</el-button>
      </div>
      <div class="quick-pair-code">
        <code id="admin-command">{{ setupCommand }}</code>
        <el-button type="primary" @click="copyValue(setupCommand, '安装命令已复制')">复制命令</el-button>
      </div>
      <el-alert v-if="installPlatform === 'linux-root-once'" type="warning" :closable="false" title="高权限模式：仅在自己的 Linux 服务器上执行。首次通过 sudo 安装；经本机 ENABLE_ROOT_AGENT 确认和后台验证码审批后，自动注册 systemd root 服务并保存设备凭据。还会允许此 root Agent 的文件根目录随后台主机 roots 更新（仍受 read/write 权限限制），普通用户 Agent 不受影响。日后无需重新配对。拥有该主机 exec 授权的 MCP 客户端可能执行完整 root 命令；新主机的 exec 仍默认关闭。" />
      <p v-else class="hint">这条命令会检查 Node.js；如果没有符合要求的版本，会询问是否安装。安装到当前用户目录，无需 sudo、管理员权限或 SSH。</p>
      <h3>2. 输入一次性配对码</h3>
      <p class="hint">安装程序询问时，粘贴下面的配对码。Linux root 一次接入还需首次 sudo 授权及一次 ENABLE_ROOT_AGENT 确认；以后不再要求配对码。</p>
      <div class="quick-pair-code">
        <code id="admin-invite">{{ inviteCode }}</code>
        <el-button type="primary" @click="copyValue(inviteCode, '配对码已复制')">复制配对码</el-button>
      </div>
      <h3>3. 等待管理员确认</h3>
      <p class="hint">目标终端将显示 6 位设备确认码。请核对数字后，在下方「配对申请」中批准，设备即可自动上线。</p>
      <el-divider />
      <strong>也可以把安装步骤发给另一台电脑</strong>
      <p class="hint">下面是独立的接入页面地址；发送给目标电脑打开即可看到同样的操作界面。</p>
      <el-input :model-value="invite" readonly style="margin:8px 0" />
      <el-button plain @click="copy">复制接入链接</el-button>
      <p class="hint">有效期至 {{ new Date(expiry).toLocaleString() }}。链接只能使用一次，请勿公开转发或截图发布。</p>
    </div>
    <el-divider />
    <section class="quick-pair-setup" aria-label="Agent 登录自启与掉线恢复">
      <h3>已配对 Native Agent · 原地升级 PTY 终端（Linux/macOS）</h3>
      <p class="hint">如已经配对，不必重新配对。请在<strong>原配对的普通用户</strong>下执行，不要用 sudo；需要 Python 3。脚本会备份旧版 Agent、保留原 Token，并在用户确认后更新 PTY 组件和重启受管理的自启服务。</p>
      <div class="quick-pair-code">
        <code id="admin-pty-upgrade">{{ nativeUpgradeCommand }}</code>
        <el-button @click="copyValue(nativeUpgradeCommand, 'Native Agent 升级命令已复制')">复制 PTY 升级命令</el-button>
      </div>
      <p class="hint">如果原 Agent 使用 :18443 配对，请从旧地址打开后台复制升级命令。新配对的 Linux/macOS Agent 会自动包含 PTY 组件；Windows 暂保持原终端模式。</p>
      <el-divider />
      <h3>配对完成后 · 登录自启与掉线恢复（可选）</h3>
      <p class="hint">Agent 已内置网络断线自动重连。下面的命令可以让设备在用户登录后自动上线，并在 Agent 意外退出时重新启动。仅在<strong>已经完成配对的目标电脑</strong>上执行；设置和取消自启均需设备所有者输入 YES 确认。</p>
      <div class="toolbar">
        <el-button :type="autostartPlatform === 'macos' ? 'primary' : ''" @click="autostartPlatform = 'macos'">macOS 自启</el-button>
        <el-button :type="autostartPlatform === 'linux' ? 'primary' : ''" @click="autostartPlatform = 'linux'">Linux 自启</el-button>
        <el-button :type="autostartPlatform === 'linux-sudo' ? 'warning' : ''" @click="autostartPlatform = 'linux-sudo'">Linux sudo（高级）</el-button>
        <el-button :type="autostartPlatform === 'linux-root' ? 'danger' : ''" @click="autostartPlatform = 'linux-root'">Linux root（高级）</el-button>
        <el-button :type="autostartPlatform === 'windows' ? 'primary' : ''" @click="autostartPlatform = 'windows'">Windows 自启</el-button>
      </div>
      <p class="hint" v-if="autostartPlatform === 'macos'">使用当前用户的 launchd LaunchAgent（RunAtLoad + KeepAlive），登录后启动并自动恢复。</p>
      <p class="hint" v-else-if="autostartPlatform === 'linux'">使用 systemd 用户服务（Restart=always），登录后启动并自动恢复；未登录时运行需要管理员另行配置 linger。</p>
      <el-alert v-else-if="autostartPlatform === 'linux-sudo'" title="高级配置：仍由普通 agent 用户运行；系统用户服务设置 NoNewPrivileges=false，允许 sudo 按操作系统现有 sudoers 规则工作。不会自动授予 sudo。安装时必须输入 ENABLE_AGENT_SUDO，主机和 MCP 客户端仍需明确 exec 授权。" type="warning" :closable="false" />
      <el-alert v-else-if="autostartPlatform === 'linux-root'" title="高风险：请先在目标 Linux 的 root 登录终端独立完成新设备配对，再运行这些命令。系统级服务随开机启动；任何获 exec 权限者均可能获得 root 权限。安装时需输入 ENABLE_ROOT_AGENT，移除时输入 REMOVE_ROOT_AGENT。不要用 sudo 执行普通用户配对脚本。" type="warning" :closable="false" />
      <p class="hint" v-else>使用当前用户的 Windows 登录启动项与 Node.js 监护程序，异常退出约 5 秒后重试；登录时可能出现命令行窗口。</p>
      <p class="quick-pair-label">① 设置登录自启</p>
      <div class="quick-pair-code">
        <code id="admin-autostart-install">{{ autostartCommand('install') }}</code>
        <el-button type="primary" @click="copyValue(autostartCommand('install'), '登录自启设置命令已复制')">复制设置命令</el-button>
      </div>
      <p class="quick-pair-label">② 查看启动项状态</p>
      <div class="quick-pair-code">
        <code id="admin-autostart-status">{{ autostartCommand('status') }}</code>
        <el-button @click="copyValue(autostartCommand('status'), '状态检查命令已复制')">复制查看状态</el-button>
      </div>
      <p class="quick-pair-label">③ 取消登录自启</p>
      <div class="quick-pair-code">
        <code id="admin-autostart-remove">{{ autostartCommand('remove') }}</code>
        <el-button @click="copyValue(autostartCommand('remove'), '取消自启命令已复制')">复制取消自启</el-button>
      </div>
      <p class="hint">{{ autostartPlatform === 'linux-root'
        ? 'Linux root 选项注册的是独立 systemd 系统服务，无须图形登录即可启动；设备关机仍然离线。移除服务不等于撤销长期令牌，必须在后台另行撤销。'
        : autostartPlatform === 'linux-sudo'
          ? '此模式不会创建 sudoers 规则；你仍需使用 root 在系统上为 agent 单独配置 sudo 权限。普通用户模式可以随时重新安装以恢复 NoNewPrivileges=true。'
          : '设置为当前用户登录自启，不代表关机、休眠时仍在线。Windows 取消自启不会主动停止当前已运行的 Agent，请在本机退出程序或注销。已有多个 Agent 时，脚本会询问要操作的设备。' }}</p>
    </section>
    <div class="toolbar" style="justify-content:space-between">
      <strong>配对申请</strong><el-button @click="refresh">刷新状态</el-button>
    </div>
    <el-table :data="rows" size="small" max-height="330">
      <el-table-column label="设备" min-width="125">
        <template #default="{ row }"><b>{{ row.label }}</b><div class="hint">{{ row.device?.name || '等待设备运行 Agent' }}</div></template>
      </el-table-column>
      <el-table-column label="状态" min-width="150">
        <template #default="{ row }">
          <el-tag :type="row.state === 'requested' ? 'warning' : row.state === 'completed' ? 'success' : 'info'">{{ label(row.state) }}</el-tag>
        </template>
      </el-table-column>
      <el-table-column label="设备信息" min-width="130">
        <template #default="{ row }">{{ row.device ? row.device.platform + ' / ' + row.device.username : '—' }}</template>
      </el-table-column>
      <el-table-column label="操作" min-width="180">
        <template #default="{ row }">
          <el-button v-if="row.state === 'requested'" type="primary" size="small" @click="approve(row)">核对验证码并批准</el-button>
          <el-button v-if="row.state === 'requested' || row.state === 'invited'" size="small" text type="danger" @click="reject(row)">作废</el-button>
        </template>
      </el-table-column>
    </el-table>
    <p class="hint">安全提示：批准前请核对目标终端显示的验证码；后台不会显示验证码，防止仅凭被泄露的链接取得控制权限。原生 Agent 的命令执行权限默认关闭。</p>
    <template #footer><el-button @click="visible = false">关闭</el-button></template>
  </el-dialog>
</template>
<style scoped>
.quick-pair-setup h3 { font-size: 16px; margin: 20px 0 10px; color: #1d2b43; }
.quick-pair-setup h3:first-child { margin-top: 0; }
.quick-pair-label { margin: 12px 0 8px; font-weight: 600; font-size: 13px; }
.quick-pair-code { display:flex; align-items:center; gap:12px; padding:14px; border-radius:10px; background:#121e34; }
.quick-pair-code code { color:#d6e7ff; line-height:1.7; font:12px/1.7 ui-monospace,SFMono-Regular,Consolas,monospace; flex:1; min-width:0; overflow-wrap:anywhere; user-select:all; }
.quick-pair-code .el-button { flex-shrink:0; }
@media (max-width:560px) { .quick-pair-code { display:block; } .quick-pair-code .el-button { margin-top:12px; } }
</style>
