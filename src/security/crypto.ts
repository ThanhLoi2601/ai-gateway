import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const CIPHER_VERSION = 'v1';
const ALGORITHM = 'aes-256-gcm';
const KEY_LENGTH_BYTES = 32;
const IV_LENGTH_BYTES = 12;
const AUTH_TAG_LENGTH_BYTES = 16;

const HEX_64_REGEX = /^[0-9a-fA-F]{64}$/;
const STRICT_BASE64_REGEX = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const STRICT_BASE64URL_32_BYTES_REGEX = /^[A-Za-z0-9_-]{43}=?$/;

export class CryptoError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'CryptoError';
  }
}

function decodeStrictBase64(input: string, label: string): Buffer {
  if (!STRICT_BASE64_REGEX.test(input)) {
    throw new CryptoError(`Invalid base64 encoding for ${label}`);
  }
  const buffer = Buffer.from(input, 'base64');
  if (buffer.toString('base64') !== input) {
    throw new CryptoError(`Non-canonical base64 encoding for ${label}`);
  }
  return buffer;
}

export function parseEncryptionKey(masterKey: string | Buffer): Buffer {
  if (Buffer.isBuffer(masterKey)) {
    if (masterKey.length !== KEY_LENGTH_BYTES) {
      throw new CryptoError(`Encryption master key must be exactly ${KEY_LENGTH_BYTES} bytes`);
    }
    return Buffer.from(masterKey);
  }

  const trimmed = masterKey.trim();
  if (trimmed.length === 0) {
    throw new CryptoError('Encryption master key must not be empty');
  }

  if (HEX_64_REGEX.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }

  if (STRICT_BASE64_REGEX.test(trimmed)) {
    const decoded = Buffer.from(trimmed, 'base64');
    if (decoded.length === KEY_LENGTH_BYTES && decoded.toString('base64') === trimmed) {
      return decoded;
    }
  }

  if (STRICT_BASE64URL_32_BYTES_REGEX.test(trimmed)) {
    const normalizedInput = trimmed.endsWith('=') ? trimmed.slice(0, -1) : trimmed;
    const decoded = Buffer.from(normalizedInput, 'base64url');
    if (decoded.length === KEY_LENGTH_BYTES && decoded.toString('base64url') === normalizedInput) {
      return decoded;
    }
  }

  throw new CryptoError(
    'Encryption master key must be a 32-byte Buffer, 64-character hex string, or base64/base64url encoding of 32 bytes',
  );
}

export function encryptSecret(plaintext: string, masterKey: string | Buffer): string {
  const key = parseEncryptionKey(masterKey);
  const iv = randomBytes(IV_LENGTH_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_LENGTH_BYTES });
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return [
    CIPHER_VERSION,
    iv.toString('base64'),
    authTag.toString('base64'),
    ciphertext.toString('base64'),
  ].join(':');
}

export function decryptSecret(payload: string, masterKey: string | Buffer): string {
  const key = parseEncryptionKey(masterKey);
  const parts = payload.split(':');
  if (parts.length !== 4) {
    throw new CryptoError('Invalid encrypted secret format: expected 4 colon-separated segments');
  }

  const [version, ivB64, tagB64, ciphertextB64] = parts;
  if (
    version !== CIPHER_VERSION ||
    ivB64 === undefined ||
    tagB64 === undefined ||
    ciphertextB64 === undefined
  ) {
    throw new CryptoError(`Unsupported encrypted secret version: expected "${CIPHER_VERSION}"`);
  }

  const iv = decodeStrictBase64(ivB64, 'IV');
  const authTag = decodeStrictBase64(tagB64, 'auth tag');
  const ciphertext = decodeStrictBase64(ciphertextB64, 'ciphertext');

  if (iv.length !== IV_LENGTH_BYTES) {
    throw new CryptoError(`Invalid IV length: expected ${IV_LENGTH_BYTES} bytes`);
  }
  if (authTag.length !== AUTH_TAG_LENGTH_BYTES) {
    throw new CryptoError(`Invalid auth tag length: expected ${AUTH_TAG_LENGTH_BYTES} bytes`);
  }

  try {
    const decipher = createDecipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_LENGTH_BYTES });
    decipher.setAuthTag(authTag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return plaintext.toString('utf8');
  } catch (error) {
    throw new CryptoError('Failed to decrypt secret: authentication failed or invalid key', {
      cause: error,
    });
  }
}

export function formatKeyHint(secret: string): string {
  if (secret.length < 14) {
    return '****';
  }
  return `${secret.slice(0, 6)}...${secret.slice(-4)}`;
}
