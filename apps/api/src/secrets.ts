import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

function masterKey() {
  const encoded = process.env.APP_ENCRYPTION_KEY ?? '';
  const key = Buffer.from(encoded, 'base64');
  if (key.length !== 32 || key.toString('base64') !== encoded) throw new Error('Invalid APP_ENCRYPTION_KEY');
  return key;
}

export function sealSecret(plaintext: string, context: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', masterKey(), iv);
  cipher.setAAD(Buffer.from(context));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64');
}

export function openSecret(ciphertext: string, context: string): string {
  const envelope = Buffer.from(ciphertext, 'base64');
  if (envelope.length < 28) throw new Error('Invalid encrypted value');
  const decipher = createDecipheriv('aes-256-gcm', masterKey(), envelope.subarray(0, 12));
  decipher.setAuthTag(envelope.subarray(12, 28));
  decipher.setAAD(Buffer.from(context));
  return Buffer.concat([decipher.update(envelope.subarray(28)), decipher.final()]).toString('utf8');
}
