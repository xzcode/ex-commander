import { reactive } from 'vue';
export type ValidationIssue = { path: string; message: string };
export class ApiError extends Error {
  constructor(message: string, readonly code?: string, readonly issues: ValidationIssue[] = []) {
    super(message);
    this.name = 'ApiError';
  }
}
export type Capability = 'read' | 'write' | 'exec';
export type Grant = { hostId: string; capabilities: Capability[] };
export type Host = { _id: string; name: string; address: string; port: number; username: string; credentialId?: string; fingerprint?: string; platform: 'linux' | 'windows' | 'macos'; transport?: 'ssh' | 'agent' | 'native'; roots: string[]; tags: string[]; enabled: boolean; allowExec: boolean; revision: number; lastProbe?: { ok: boolean; at: string } };
export type User = { _id: string; username: string; role: 'admin' | 'operator' | 'viewer'; grants: Grant[]; enabled: boolean };
export const state = reactive({ user: null as User | null, csrf: '', dirty: false });
export function allowed(hostId: string, capability: Capability) {
  return Boolean(state.user && (state.user.role === 'admin' || (state.user.role !== 'viewer' || capability === 'read') && state.user.grants.some(g => g.hostId === hostId && g.capabilities.includes(capability))));
}
export async function api<T = any>(url: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(url, { method, credentials: 'same-origin', headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(method === 'GET' ? {} : { 'X-CSRF-Token': state.csrf }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const result = await response.json().catch(() => ({ message: `HTTP ${response.status}` }));
  if (!response.ok) {
    if (response.status === 401 && url !== '/api/login') { state.user = null; state.csrf = ''; }
    const issues: ValidationIssue[] = Array.isArray(result.issues)
      ? result.issues.filter((item: any) => typeof item?.path === 'string' && typeof item?.message === 'string')
          .map((item: any) => ({ path: item.path, message: item.message }))
      : [];
    // Keep structured field paths so forms can explain invalid inputs without
    // ever echoing submitted secrets or relying on generic server messages.
    throw new ApiError(result.message ?? result.error ?? '请求失败', result.code, issues);
  }
  return result;
}
export const tool = <T = any>(name: string, args: Record<string, unknown> = {}) => api<T>(`/api/tools/${name}`, 'POST', args);
function encodeBase64(bytes: Uint8Array) {
  const pieces: string[] = [];
  for (let i = 0; i < bytes.length; i += 16384)
    pieces.push(String.fromCharCode(...bytes.subarray(i, i + 16384)));
  return btoa(pieces.join(''));
}
export async function upload(hostId: string, path: string, file: File, progress?: (received: number, total: number) => void, signal?: AbortSignal) {
  const config = await tool<{ limits: { uploadBytes: number; uploadChunkBytes: number } }>('get_config');
  const limit = config.limits.uploadBytes, chunkBytes = config.limits.uploadChunkBytes;
  if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(chunkBytes) || chunkBytes < 1 || chunkBytes > 4 * 1024 * 1024)
    throw new Error('服务端尚未支持新的分块上传协议，请刷新或升级服务端');
  if (file.size > limit) throw new Error('文件超过当前单文件上传上限：' + (limit / 1e9) + ' GB');
  const checkCancelled = () => { if (signal?.aborted) throw new Error('上传已取消'); };
  checkCancelled();
  progress?.(0, file.size);
  if (file.size <= chunkBytes) {
    const data = encodeBase64(new Uint8Array(await file.arrayBuffer()));
    checkCancelled();
    const result = await tool('upload_file', { host_id: hostId, path, data_base64: data });
    progress?.(file.size, file.size);
    return result;
  }
  const session = await tool<{ upload_id: string; chunk_bytes: number }>('begin_upload', { host_id: hostId, path, size: file.size });
  let received = 0;
  try {
    while (received < file.size) {
      checkCancelled();
      const started = Date.now(), next = Math.min(received + chunkBytes, file.size);
      const data = encodeBase64(new Uint8Array(await file.slice(received, next).arrayBuffer()));
      checkCancelled();
      const result = await tool<{ received: number }>('upload_chunk', { upload_id: session.upload_id, offset: received, data_base64: data });
      if (result.received !== next) throw new Error('服务器返回的上传位置不正确');
      received = next;
      progress?.(received, file.size);
      // Keep one sequential upload comfortably below the controller's API rate limit.
      const remaining = 260 - (Date.now() - started);
      if (remaining > 0 && received < file.size) await new Promise(resolve => setTimeout(resolve, remaining));
    }
    checkCancelled();
    return await tool('finish_upload', { upload_id: session.upload_id });
  } catch (error) {
    await tool('cancel_upload', { upload_id: session.upload_id }).catch(() => undefined);
    throw error;
  }
}
export async function download(hostId: string, path: string) {
  const response = await fetch(`/api/files/download?${new URLSearchParams({ hostId, path })}`, { credentials: 'same-origin' });
  if (!response.ok) { const e = await response.json(); throw new Error(e.message ?? '下载失败'); }
  const url = URL.createObjectURL(await response.blob()), a = document.createElement('a'); a.href = url; a.download = path.split('/').pop() ?? 'download'; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export const date = (value?: string) => value ? new Date(value).toLocaleString() : '尚未检查';
