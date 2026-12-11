<script setup lang="ts">
import { ref, onMounted } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { api, date } from '../api';

type CredentialRow = {
  _id: string; name: string; kind: 'privateKey' | 'password';
  createdAt: string; generated?: boolean; publicKey?: string; publicKeyFingerprint?: string;
};
type GeneratedKey = { id: string; publicKey: string; publicKeyFingerprint: string };

const rows = ref<CredentialRow[]>([]);
const name = ref(''), kind = ref<'privateKey' | 'password'>('privateKey');
const privateKey = ref(''), passphrase = ref(''), password = ref('');
const editing = ref(''), error = ref(''), busy = ref(false);
const publicKey = ref(''), publicKeyFingerprint = ref('');

async function load() { rows.value = await api<CredentialRow[]>('/api/credentials'); }
function reset() {
  name.value = ''; kind.value = 'privateKey'; privateKey.value = '';
  passphrase.value = ''; password.value = ''; editing.value = '';
}
function edit(row: CredentialRow) {
  reset(); editing.value = row._id; name.value = row.name; kind.value = row.kind;
}
async function save() {
  busy.value = true; error.value = '';
  try {
    const secret = kind.value === 'privateKey'
      ? { kind: 'privateKey', privateKey: privateKey.value, ...(passphrase.value ? { passphrase: passphrase.value } : {}) }
      : { kind: 'password', password: password.value };
    await api(editing.value ? `/api/credentials/${editing.value}` : '/api/credentials', editing.value ? 'PUT' : 'POST', { name: name.value, secret });
    reset(); await load(); ElMessage.success('凭据已加密保存');
  } catch (e) { error.value = (e as Error).message; }
  finally { busy.value = false; }
}
async function generate() {
  error.value = '';
  if (!name.value.trim()) { error.value = '请先填写新凭据的名称'; return; }
  if (editing.value) { error.value = '自动生成会新增凭据，请先清空当前替换操作'; return; }
  busy.value = true;
  try {
    const result = await api<GeneratedKey>('/api/credentials/generate', 'POST', { name: name.value.trim() });
    publicKey.value = result.publicKey; publicKeyFingerprint.value = result.publicKeyFingerprint;
    reset(); await load(); ElMessage.success('Ed25519 密钥已生成，私钥已加密保存');
  } catch (e) { error.value = (e as Error).message; }
  finally { busy.value = false; }
}
function showPublicKey(row: CredentialRow) {
  publicKey.value = row.publicKey ?? '';
  publicKeyFingerprint.value = row.publicKeyFingerprint ?? '';
}
async function copyPublicKey() {
  try { await navigator.clipboard.writeText(publicKey.value); ElMessage.success('公钥已复制'); }
  catch { ElMessage.error('复制失败，请手动选中公钥并复制'); }
}
async function remove(id: string) {
  try {
    await ElMessageBox.confirm('删除未被主机使用的凭据？', '删除凭据', { type: 'warning' });
    await api(`/api/credentials/${id}`, 'DELETE', {});
    await load(); ElMessage.success('凭据已删除');
  } catch (e) { if (e instanceof Error && e.message !== 'cancel') error.value = e.message; }
}
onMounted(() => { void load().catch(e => { error.value = e.message; }); });
</script>

<template>
  <div class="section-head">
    <div>
      <h2>SSH 凭据</h2>
      <p>私钥以 AES-256-GCM 加密保存；支持自动生成 Ed25519 密钥。私钥不在后台回显。</p>
    </div>
  </div>
  <el-alert v-if="error" :title="error" type="error" :closable="false" />
  <div class="panel narrow">
    <h3>{{ editing ? '替换凭据' : '添加 SSH 凭据' }}</h3>
    <el-form label-position="top" @submit.prevent="save">
      <el-form-item label="名称">
        <el-input v-model="name" maxlength="100" placeholder="例如：主机 deploy 账号" />
      </el-form-item>
      <el-form-item label="类型">
        <el-radio-group v-model="kind">
          <el-radio-button value="privateKey">SSH 私钥</el-radio-button>
          <el-radio-button value="password">SSH 密码</el-radio-button>
        </el-radio-group>
      </el-form-item>
      <template v-if="kind === 'privateKey'">
        <el-form-item label="私钥内容（手动导入时使用）">
          <el-input v-model="privateKey" type="textarea" :rows="6" autocomplete="off" placeholder="-----BEGIN OPENSSH PRIVATE KEY-----" />
        </el-form-item>
        <el-form-item label="私钥口令（可选）">
          <el-input v-model="passphrase" type="password" autocomplete="new-password" show-password />
        </el-form-item>
      </template>
      <el-form-item v-else label="SSH 密码">
        <el-input v-model="password" type="password" autocomplete="new-password" show-password />
      </el-form-item>
      <div class="toolbar">
        <el-button type="primary" :loading="busy" @click="save">加密保存</el-button>
        <el-button v-if="kind === 'privateKey' && !editing" type="success" plain :loading="busy" @click="generate">自动生成 Ed25519 密钥</el-button>
        <el-button :disabled="busy" @click="reset">清空</el-button>
      </div>
      <p v-if="kind === 'privateKey' && !editing" class="hint">自动生成时无需填写私钥内容，只需输入名称。生成后可在列表中随时查看公钥。</p>
    </el-form>
  </div>
  <div v-if="publicKey" class="panel narrow">
    <h3>生成的 SSH 公钥</h3>
    <p class="hint">将此公钥添加到目标服务器对应 SSH 账号的 <code>~/.ssh/authorized_keys</code>。系统不会自行安装公钥或修改远程账号。</p>
    <el-input :model-value="publicKey" type="textarea" :rows="4" readonly />
    <p class="hint">用户公钥指纹：<code>{{ publicKeyFingerprint }}</code>（不是远程 SSH 主机指纹；添加主机时仍须单独核实主机指纹）。</p>
    <el-button type="primary" @click="copyPublicKey">复制公钥</el-button>
    <el-button @click="publicKey = ''; publicKeyFingerprint = ''">收起</el-button>
  </div>
  <el-table :data="rows" stripe>
    <el-table-column prop="name" label="名称" min-width="160" />
    <el-table-column label="类型" min-width="140">
      <template #default="{ row }">{{ row.generated ? 'Ed25519 自动生成' : row.kind === 'privateKey' ? 'SSH 私钥' : 'SSH 密码' }}</template>
    </el-table-column>
    <el-table-column label="创建时间" min-width="160">
      <template #default="{ row }">{{ date(row.createdAt) }}</template>
    </el-table-column>
    <el-table-column label="操作" min-width="240">
      <template #default="{ row }">
        <el-button v-if="row.publicKey" text type="primary" @click="showPublicKey(row)">查看公钥</el-button>
        <el-button text @click="edit(row)">替换</el-button>
        <el-button text type="danger" @click="remove(row._id)">删除</el-button>
      </template>
    </el-table-column>
  </el-table>
</template>
