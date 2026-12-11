<script setup lang="ts">
import { ref, onMounted } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import GrantPicker from '../components/GrantPicker.vue';
import { api, date, state, type Host, type Grant, type Capability } from '../api';

const props = defineProps<{ hosts: Host[] }>();
const tokens = ref<any[]>([]), clients = ref<any[]>([]), grants = ref<Grant[]>([]);
const name = ref('Development client'), days = ref(30), newToken = ref(''), error = ref('');
const clientName = ref(''), redirects = ref('');
const registrationEndpoint = ref('');
const authorizationMode = ref<'snapshot' | 'dynamic_all'>('snapshot');
const dynamicCapabilities = ref<Capability[]>(['read']);
const endpoint = `${location.origin}/mcp`;
const permissionLabel: Record<Capability, string> = { read: '读取', write: '写入', exec: '终端执行' };

async function load() {
  tokens.value = await api('/api/tokens');
  if (state.user?.role === 'admin') clients.value = await api('/api/oauth/clients');
  const metadata = await api<{ registration_endpoint?: string }>('/.well-known/oauth-authorization-server').catch(() => ({ registration_endpoint: '' }));
  registrationEndpoint.value = metadata.registration_endpoint ?? '';
}
async function createToken() {
  error.value = '';
  try {
    const dynamic = authorizationMode.value === 'dynamic_all';
    if (dynamic) {
      if (!dynamicCapabilities.value.length) { error.value = '至少选择一种权限'; return; }
      const exec = dynamicCapabilities.value.includes('exec');
      await ElMessageBox.confirm(
        exec
          ? '将授权这个 MCP Token 在当前及未来新增的所有已启用服务器上使用所选权限。只要某台主机允许终端执行，Token 便可使用对应系统账号执行命令。确认创建动态授权 Token？'
          : '将授权这个 MCP Token 自动访问当前及未来新增的所有已启用服务器（限所选权限）。新服务器不需要重新创建 Token。确认创建？',
        '确认动态授权全部服务器',
        { type: 'warning', confirmButtonText: '确认创建', cancelButtonText: '取消' }
      );
    }
    const body = dynamic
      ? { name: name.value, days: days.value, authorizationMode: 'dynamic_all',
          dynamicCapabilities: dynamicCapabilities.value }
      : { name: name.value, days: days.value, authorizationMode: 'snapshot', grants: grants.value };
    const result = await api<{ token: string }>('/api/tokens', 'POST', body);
    newToken.value = result.token;
    await load();
    ElMessage.success('MCP Token 已生成');
  } catch (e) {
    if (e === 'cancel' || e === 'close') return;
    error.value = (e as Error).message;
  }
}
async function revoke(id: string, oauth = false) {
  try {
    await ElMessageBox.confirm(oauth ? '禁用客户端并撤销其访问令牌？' : '撤销此访问令牌？', '撤销授权', { type: 'warning' });
    await api(oauth ? `/api/oauth/clients/${id}` : `/api/tokens/${id}`, 'DELETE', {});
    await load();
  } catch (e) {
    if (e !== 'cancel' && e !== 'close') error.value = (e as Error).message;
  }
}
async function createClient() {
  try {
    const result = await api<{ client_id: string }>('/api/oauth/clients', 'POST', {
      name: clientName.value, redirectUris: redirects.value.split('\n').map(s => s.trim()).filter(Boolean)
    });
    ElMessage.success(`客户端已注册：${result.client_id}`);
    clientName.value = ''; redirects.value = ''; await load();
  } catch (e) { error.value = (e as Error).message; }
}
onMounted(() => { void load().catch(e => { error.value = e.message; }); });
</script>

<template>
  <div class="section-head">
    <div>
      <h2>MCP 接入与授权</h2>
      <p>HTTPS MCP：<code>{{ endpoint }}</code> · 支持个人令牌与 OAuth Authorization Code + PKCE。</p>
    </div>
  </div>
  <el-alert v-if="error" :title="error" type="error" :closable="false" />
  <div class="panel">
    <h3>创建个人访问令牌</h3>
    <div class="toolbar">
      <el-input v-model="name" placeholder="客户端名称" />
      <el-input-number v-model="days" :min="1" :max="365" />
      <span>天后到期（最长 365 天，默认 30 天）</span>
    </div>
    <div v-if="state.user?.role === 'admin'" class="toolbar">
      <strong>授权模式</strong>
      <el-radio-group v-model="authorizationMode">
        <el-radio-button value="snapshot">指定服务器 / 静态全部</el-radio-button>
        <el-radio-button value="dynamic_all">动态全部服务器（含未来新增）</el-radio-button>
      </el-radio-group>
    </div>
    <template v-if="authorizationMode === 'snapshot' || state.user?.role !== 'admin'">
      <GrantPicker v-model="grants" :hosts="props.hosts" bulk />
      <p class="hint">此次令牌授权 {{ grants.length }} 台当前服务器。后续新增服务器不会自动继承权限。</p>
    </template>
    <template v-else>
      <el-alert title="动态模式会自动包含未来新增的服务器，适合仅由你本人使用的可信 MCP 客户端。旧 Token 不会自动升级。" type="warning" :closable="false" />
      <p>授权能力：</p>
      <el-checkbox-group v-model="dynamicCapabilities" class="toolbar">
        <el-checkbox value="read">读取</el-checkbox>
        <el-checkbox value="write">写入</el-checkbox>
        <el-checkbox value="exec">终端执行</el-checkbox>
      </el-checkbox-group>
      <p class="hint">只有已启用的服务器可访问；终端执行还要求主机明确打开 allowExec。动态授权仍受当前管理员身份、令牌有效期和撤销操作约束。</p>
    </template>
    <el-button type="primary" :disabled="authorizationMode === 'dynamic_all' ? !dynamicCapabilities.length : !grants.length" @click="createToken">生成令牌</el-button>
    <div v-if="newToken" class="secret-once">
      <el-alert title="令牌只在这里显示一次。请保存到客户端的受保护密钥文件，不要发到聊天或提交到 Git。" type="warning" :closable="false" />
      <el-input :model-value="newToken" readonly />
      <el-button @click="newToken = ''">已保存，隐藏令牌</el-button>
    </div>
  </div>
  <el-table :data="tokens" stripe>
    <el-table-column prop="name" label="令牌名称" min-width="180" />
    <el-table-column label="到期时间" min-width="180"><template #default="{ row }">{{ date(row.expiresAt) }}</template></el-table-column>
    <el-table-column label="授权范围" min-width="210">
      <template #default="{ row }">
        <template v-if="row.authorizationMode === 'dynamic_all'">
          <el-tag type="warning">动态全部服务器</el-tag>
          <div class="hint">{{ (row.dynamicCapabilities || []).map((c: Capability) => permissionLabel[c]).join(' / ') }}</div>
        </template>
        <template v-else>{{ row.grants?.length ?? 0 }} 台（静态）</template>
      </template>
    </el-table-column>
    <el-table-column label="状态" width="120"><template #default="{ row }">{{ row.revoked ? '已撤销' : '未撤销' }}</template></el-table-column>
    <el-table-column label="操作" width="100">
      <template #default="{ row }"><el-button text type="danger" :disabled="row.revoked" @click="revoke(row._id)">撤销</el-button></template>
    </el-table-column>
  </el-table>
  <div v-if="state.user?.role === 'admin'" class="panel">
    <h3>ChatGPT OAuth 自动注册（DCR）</h3>
    <p v-if="registrationEndpoint" class="hint">
      已启用 DCR。ChatGPT 添加自定义 MCP 时，填写 <code>{{ endpoint }}</code>，选择 OAuth →
      动态客户端注册（DCR）；不需要手动填写客户端 ID 或密钥。仍需登录并确认客户端授权。
    </p>
    <p v-else class="hint">DCR 尚未启用：需要部署管理员设置允许的 OAuth 回调域名。</p>
    <p class="hint">DCR 注册端点：<code>{{ registrationEndpoint || '未公布' }}</code>。手动注册 OAuth 客户端的方式仍可继续使用。</p>
  </div>
  <div v-if="state.user?.role === 'admin'" class="panel">
    <h3>OAuth 客户端</h3>
    <p class="hint">精确登记客户端提供的回调地址。动态注册默认关闭；需要时在部署配置中设置回调域名允许列表。</p>
    <div class="toolbar">
      <el-input v-model="clientName" placeholder="客户端名称" />
      <el-input v-model="redirects" type="textarea" placeholder="每行一个 HTTPS 回调地址；本地客户端可使用 loopback HTTP" />
      <el-button type="primary" @click="createClient">注册</el-button>
    </div>
    <el-table :data="clients">
      <el-table-column prop="name" label="名称" />
      <el-table-column prop="_id" label="Client ID" min-width="300" />
      <el-table-column label="回调地址" min-width="240">
        <template #default="{ row }"><div v-for="url in row.redirectUris" :key="url">{{ url }}</div></template>
      </el-table-column>
      <el-table-column label="操作" width="100">
        <template #default="{ row }"><el-button text type="danger" :disabled="!row.enabled" @click="revoke(row._id, true)">禁用</el-button></template>
      </el-table-column>
    </el-table>
  </div>
  <div class="panel">
    <h3>本地 stdio 接入</h3>
    <pre>node apps/server/dist/bridge.js
# 环境变量：
MCP_URL={{ endpoint }}
MCP_TOKEN_FILE=/absolute/path/to/protected-token</pre>
    <p class="hint">stdio 桥接器只需要 MCP 令牌，不需要 MongoDB 密码或 SSH 私钥。</p>
  </div>
</template>
