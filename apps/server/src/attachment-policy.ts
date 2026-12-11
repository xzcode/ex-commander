import { z } from 'zod';
import { isIP } from 'node:net';
import { fail } from './domain.js';
import type { Store } from './store.js';

// Match storage-specific endpoint families, not entire cloud vendor domains.
// A leading *. matches one or more labels; other * characters are whole
// labels or a suffix within a label (e.g. oss-* or s3-*).
const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export function isAttachmentHostname(value: string): boolean {
  const labels = value.split('.');
  return value.length <= 253 && labels.length >= 2 && !isIP(value) &&
    /[a-z]/.test(labels.at(-1)!) && labels.every(label => dnsLabel.test(label));
}
export function validAttachmentDomainPattern(value: string): boolean {
  const labels = value.split('.');
  return value.length <= 253 && labels.length >= 2 && !isIP(value) &&
    /[a-z]/.test(labels.at(-1)!) && labels.slice(-2).every(label => dnsLabel.test(label)) &&
    labels.every(label => dnsLabel.test(label) || label === '*' ||
      /^[a-z0-9][a-z0-9-]{0,60}\*$/.test(label));
}
export function matchesAttachmentDomain(host: string, pattern: string): boolean {
  if (!isAttachmentHostname(host) || !validAttachmentDomainPattern(pattern)) return false;
  const rules = pattern.split('.');
  let labels = host.split('.');
  if (rules[0] === '*') {
    if (labels.length < rules.length) return false;
    labels = labels.slice(labels.length - rules.length);
  } else if (labels.length !== rules.length) return false;
  return rules.every((rule, i) => rule === '*' || (rule.endsWith('*')
    ? labels[i]!.startsWith(rule.slice(0, -1)) && labels[i]!.length > rule.length - 1
    : labels[i] === rule));
}
export const attachmentPolicySchema = z.object({
  allowedDomains: z.array(z.string().trim().toLowerCase().refine(validAttachmentDomainPattern,
    'Enter a DNS hostname or a bounded domain pattern, not a URL, IP address or bare wildcard')).max(256)
    .transform(values => [...new Set(values)]),
  requireHttps: z.boolean(),
  followRedirects: z.boolean(),
  allowCrossOriginRedirects: z.boolean(),
  maxRedirects: z.number().int().min(0).max(10)
}).strict();
export type AttachmentPolicy = z.infer<typeof attachmentPolicySchema>;
export const DEFAULT_ATTACHMENT_POLICY: AttachmentPolicy = {
  allowedDomains: [
    'oaiusercontent.com', '*.oaiusercontent.com', 'chatgpt.com', 'chat.openai.com',
    '*.blob.core.windows.net', '*.dfs.core.windows.net',
    '*.blob.storage.azure.net', '*.dfs.storage.azure.net',
    '*.blob.core.chinacloudapi.cn', '*.dfs.core.chinacloudapi.cn',
    '*.blob.core.usgovcloudapi.net', '*.dfs.core.usgovcloudapi.net',
    's3.amazonaws.com', '*.s3.amazonaws.com', 's3.*.amazonaws.com', '*.s3.*.amazonaws.com',
    's3-*.amazonaws.com', '*.s3-*.amazonaws.com',
    's3.dualstack.*.amazonaws.com', '*.s3.dualstack.*.amazonaws.com',
    '*.s3-accelerate.dualstack.amazonaws.com',
    's3.*.amazonaws.com.cn', '*.s3.*.amazonaws.com.cn',
    's3.dualstack.*.amazonaws.com.cn', '*.s3.dualstack.*.amazonaws.com.cn',
    'storage.googleapis.com', '*.storage.googleapis.com', 'content-storage.googleapis.com',
    '*.r2.cloudflarestorage.com', '*.r2.dev',
    'oss-*.aliyuncs.com', '*.oss-*.aliyuncs.com', '*.oss.aliyuncs.com',
    'cos.*.myqcloud.com', '*.cos.*.myqcloud.com',
    'obs.*.myhuaweicloud.com', '*.obs.*.myhuaweicloud.com',
    '*.digitaloceanspaces.com', '*.backblazeb2.com',
    's3.wasabisys.com', '*.s3.wasabisys.com', 's3.*.wasabisys.com', '*.s3.*.wasabisys.com',
    's3-*.wasabisys.com', '*.s3-*.wasabisys.com',
    'objectstorage.*.oraclecloud.com', '*.objectstorage.*.oraclecloud.com',
    '*.cloudfront.net', '*.azureedge.net'
  ],
  requireHttps: true, followRedirects: true, allowCrossOriginRedirects: true, maxRedirects: 5
};
export async function getAttachmentPolicy(store: Store): Promise<AttachmentPolicy> {
  const row = await store.col('settings').findOne({ _id: 'attachment-provider' });
  if (!row) return { ...DEFAULT_ATTACHMENT_POLICY, allowedDomains: [...DEFAULT_ATTACHMENT_POLICY.allowedDomains] };
  const parsed = attachmentPolicySchema.safeParse(row.policy);
  if (!parsed.success) fail('ATTACHMENT_POLICY_INVALID', 'Invalid attachment provider settings; review the administrator configuration', 503);
  return parsed.data;
}
