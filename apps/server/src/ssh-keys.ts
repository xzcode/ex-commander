import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { fingerprint } from './security.js';

const uint32 = (value: number): Buffer => {
  const result = Buffer.alloc(4);
  result.writeUInt32BE(value);
  return result;
};
const sshString = (value: string | Buffer): Buffer => {
  const bytes = typeof value === 'string' ? Buffer.from(value, 'utf8') : value;
  return Buffer.concat([uint32(bytes.length), bytes]);
};

/**
 * Generate an Ed25519 pair in OpenSSH format without spawning ssh-keygen.
 * The controller must encrypt the private key before storage, and must
 * never return it through the HTTP API, logs, or audit records.
 */
export function generateSshEd25519KeyPair(credentialId: string) {
  const { privateKey } = generateKeyPairSync('ed25519');
  const jwk = privateKey.export({ format: 'jwk' });
  const seed = Buffer.from(jwk.d ?? '', 'base64url');
  const publicBytes = Buffer.from(jwk.x ?? '', 'base64url');
  if (seed.length !== 32 || publicBytes.length !== 32)
    throw new Error('Node.js did not produce a valid Ed25519 key');

  const publicBlob = Buffer.concat([sshString('ssh-ed25519'), sshString(publicBytes)]);
  const check = randomBytes(4);
  const comment = 'remote-commander-' + credentialId;
  const privateBlock = Buffer.concat([
    check, check, sshString('ssh-ed25519'), sshString(publicBytes),
    sshString(Buffer.concat([seed, publicBytes])), sshString(comment)
  ]);
  const padLength = 8 - (privateBlock.length % 8);
  const padding = Buffer.from(Array.from({ length: padLength }, (_, index) => index + 1));
  const openssh = Buffer.concat([
    Buffer.from('openssh-key-v1\0', 'utf8'),
    sshString('none'), sshString('none'), sshString(Buffer.alloc(0)),
    uint32(1), sshString(publicBlob), sshString(Buffer.concat([privateBlock, padding]))
  ]);
  const encoded = openssh.toString('base64').match(/.{1,70}/g)?.join('\n');
  if (!encoded) throw new Error('Cannot encode an OpenSSH private key');
  return {
    privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\n' + encoded + '\n-----END OPENSSH PRIVATE KEY-----\n',
    publicKey: 'ssh-ed25519 ' + publicBlob.toString('base64') + ' ' + comment,
    publicKeyFingerprint: fingerprint(publicBlob)
  };
}
