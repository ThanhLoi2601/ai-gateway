import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const VIRTUAL_KEY_PREFIX = 'vkey_';
export const KEY_PREFIX_DISPLAY_LENGTH = 12;

export interface GeneratedVirtualKey {
  apiKey: string;
  keyHash: string;
  keyPrefix: string;
}

export function hashVirtualKey(apiKey: string): string {
  return createHash('sha256').update(apiKey, 'utf8').digest('hex');
}

export function extractKeyPrefix(apiKey: string): string {
  return apiKey.slice(0, KEY_PREFIX_DISPLAY_LENGTH);
}

export function generateVirtualKey(): GeneratedVirtualKey {
  const apiKey = `${VIRTUAL_KEY_PREFIX}${randomBytes(24).toString('base64url')}`;
  return {
    apiKey,
    keyHash: hashVirtualKey(apiKey),
    keyPrefix: extractKeyPrefix(apiKey),
  };
}

export function timingSafeStringEqual(a: string, b: string): boolean {
  const hashA = createHash('sha256').update(a, 'utf8').digest();
  const hashB = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(hashA, hashB);
}
