import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  CryptoError,
  decryptSecret,
  encryptSecret,
  parseEncryptionKey,
} from '../../src/security/crypto.js';

const V1_FORMAT_REGEX = /^v1:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]*$/;

describe('AES-256-GCM crypto helper', () => {
  const hexKey = randomBytes(32).toString('hex');
  const base64Key = randomBytes(32).toString('base64');
  const wrongHexKey = randomBytes(32).toString('hex');

  it('roundtrips ASCII, Unicode, and empty plaintexts with hex and base64 keys', () => {
    const cases = ['sk-ant-secret-key', 'xin chào tiếng Việt 🔐', ''];

    for (const plaintext of cases) {
      const encryptedHex = encryptSecret(plaintext, hexKey);
      expect(encryptedHex).toMatch(V1_FORMAT_REGEX);
      const [, ivB64, tagB64] = encryptedHex.split(':');
      expect(Buffer.from(ivB64 ?? '', 'base64')).toHaveLength(12);
      expect(Buffer.from(tagB64 ?? '', 'base64')).toHaveLength(16);
      expect(decryptSecret(encryptedHex, hexKey)).toBe(plaintext);

      const encryptedBase64 = encryptSecret(plaintext, base64Key);
      expect(encryptedBase64).toMatch(V1_FORMAT_REGEX);
      expect(decryptSecret(encryptedBase64, base64Key)).toBe(plaintext);
    }
  });

  it('uses a fresh random IV on every encryption call', () => {
    const first = encryptSecret('same-secret', hexKey);
    const second = encryptSecret('same-secret', hexKey);
    expect(first).not.toBe(second);
    expect(first.split(':')[1]).not.toBe(second.split(':')[1]);
  });

  it('rejects tampered ciphertext, auth tag, IV, and wrong master key', () => {
    const encrypted = encryptSecret('sensitive-upstream-key', hexKey);
    const [version, ivB64, tagB64, ctB64] = encrypted.split(':');

    const tamperFirstByte = (b64: string): string => {
      const buf = Buffer.from(b64, 'base64');
      buf[0] = (buf[0] ?? 0) ^ 0xff;
      return buf.toString('base64');
    };

    const tamperedCt = [version, ivB64, tagB64, tamperFirstByte(ctB64 ?? '')].join(':');
    const tamperedTag = [version, ivB64, tamperFirstByte(tagB64 ?? ''), ctB64].join(':');
    const tamperedIv = [version, tamperFirstByte(ivB64 ?? ''), tagB64, ctB64].join(':');

    expect(() => decryptSecret(tamperedCt, hexKey)).toThrow(CryptoError);
    expect(() => decryptSecret(tamperedTag, hexKey)).toThrow(CryptoError);
    expect(() => decryptSecret(tamperedIv, hexKey)).toThrow(CryptoError);
    expect(() => decryptSecret(encrypted, wrongHexKey)).toThrow(CryptoError);
  });

  it('supports 32-byte base64url keys with -/_ and alphanumeric-only characters', () => {
    const rawUrlSafeKey = Buffer.alloc(32);
    rawUrlSafeKey[0] = 0xfb;
    rawUrlSafeKey[1] = 0xff;
    rawUrlSafeKey[2] = 0xfe;
    const base64urlUnpadded = rawUrlSafeKey.toString('base64url');
    expect(base64urlUnpadded).toHaveLength(43);
    expect(base64urlUnpadded).toMatch(/[-_]/);

    const encryptedUrlSafe = encryptSecret('url-safe-secret', base64urlUnpadded);
    expect(decryptSecret(encryptedUrlSafe, base64urlUnpadded)).toBe('url-safe-secret');
    expect(decryptSecret(encryptedUrlSafe, `${base64urlUnpadded}=`)).toBe('url-safe-secret');

    const alphaOnlyBase64url = 'A'.repeat(43);
    const encryptedAlpha = encryptSecret('alpha-only-secret', alphaOnlyBase64url);
    expect(decryptSecret(encryptedAlpha, alphaOnlyBase64url)).toBe('alpha-only-secret');
    expect(decryptSecret(encryptedAlpha, `${alphaOnlyBase64url}=`)).toBe('alpha-only-secret');
  });

  it('rejects malformed envelopes, wrong IV/tag lengths, and invalid master keys', () => {
    const valid = encryptSecret('secret', hexKey);
    const [, ivB64, tagB64, ctB64] = valid.split(':');
    const shortIvB64 = Buffer.alloc(8).toString('base64');
    const shortTagB64 = Buffer.alloc(12).toString('base64');

    expect(() => decryptSecret(`v2:${ivB64}:${tagB64}:${ctB64}`, hexKey)).toThrow(CryptoError);
    expect(() => decryptSecret('v1:only:three', hexKey)).toThrow(CryptoError);
    expect(() => decryptSecret('v1:not!base64:aaaa:bbbb', hexKey)).toThrow(CryptoError);
    expect(() => decryptSecret(`v1:${shortIvB64}:${tagB64}:${ctB64}`, hexKey)).toThrow(
      /Invalid IV length/,
    );
    expect(() => decryptSecret(`v1:${ivB64}:${shortTagB64}:${ctB64}`, hexKey)).toThrow(
      /Invalid auth tag length/,
    );
    expect(() => parseEncryptionKey(`${'A'.repeat(42)}B`)).toThrow(CryptoError);
    expect(() => parseEncryptionKey(`${'A'.repeat(43)}==`)).toThrow(CryptoError);
    expect(() => parseEncryptionKey('not-a-valid-32-byte-key')).toThrow(CryptoError);
    expect(() => parseEncryptionKey('')).toThrow(CryptoError);
    expect(() => parseEncryptionKey(Buffer.alloc(16))).toThrow(CryptoError);
  });
});
