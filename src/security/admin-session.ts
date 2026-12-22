import { createHmac, randomBytes } from 'node:crypto';
import { timingSafeStringEqual } from './hash.js';

export const ADMIN_SESSION_COOKIE_NAME = 'ai_gw_session';
export const ADMIN_SESSION_TTL_SEC = 43200; // 12 hours
const SESSION_VERSION = 'v1';
const SESSION_SIGNING_PREFIX = 'ai-gw-session-v1:';
const NONCE_HEX_REGEX = /^[0-9a-f]{32}$/i;
const SIG_HEX_REGEX = /^[0-9a-f]{64}$/i;
const EPOCH_SEC_REGEX = /^\d+$/;

export const DEFAULT_LOGIN_MAX_ATTEMPTS = 10;
export const DEFAULT_LOGIN_WINDOW_MS = 5 * 60 * 1000;
export const DEFAULT_LOGIN_MAX_TRACKED_IPS = 10_000;

export interface SignedAdminSession {
  cookieValue: string;
  expiresAt: number;
}

export type VerifyAdminSessionResult = { valid: true; expiresAt: number } | { valid: false };

function computeSessionSignature(adminMasterKey: string, expSec: string, nonceHex: string): string {
  return createHmac('sha256', adminMasterKey)
    .update(`${SESSION_SIGNING_PREFIX}${expSec}.${nonceHex}`, 'utf8')
    .digest('hex');
}

export function signAdminSessionCookie(
  adminMasterKey: string,
  nowMs: number = Date.now(),
): SignedAdminSession {
  const expSec = Math.floor(nowMs / 1000) + ADMIN_SESSION_TTL_SEC;
  const expStr = String(expSec);
  const nonceHex = randomBytes(16).toString('hex');
  const sigHex = computeSessionSignature(adminMasterKey, expStr, nonceHex);
  return {
    cookieValue: `${SESSION_VERSION}.${expStr}.${nonceHex}.${sigHex}`,
    expiresAt: expSec * 1000,
  };
}

export function verifyAdminSessionCookie(
  cookieValue: string,
  adminMasterKey: string,
  nowMs: number = Date.now(),
): VerifyAdminSessionResult {
  if (adminMasterKey.length === 0 || cookieValue.length === 0) {
    return { valid: false };
  }

  const parts = cookieValue.split('.');
  if (parts.length !== 4) {
    return { valid: false };
  }

  const [version, expStr, nonceHex, sigHex] = parts;
  if (
    version !== SESSION_VERSION ||
    expStr === undefined ||
    nonceHex === undefined ||
    sigHex === undefined
  ) {
    return { valid: false };
  }

  if (!EPOCH_SEC_REGEX.test(expStr)) {
    return { valid: false };
  }
  const expSec = Number.parseInt(expStr, 10);
  if (!Number.isSafeInteger(expSec) || expSec <= 0) {
    return { valid: false };
  }

  const expiresAt = expSec * 1000;
  if (expiresAt <= nowMs) {
    return { valid: false };
  }

  if (!NONCE_HEX_REGEX.test(nonceHex) || !SIG_HEX_REGEX.test(sigHex)) {
    return { valid: false };
  }

  const expectedSig = computeSessionSignature(adminMasterKey, expStr, nonceHex);
  if (!timingSafeStringEqual(sigHex.toLowerCase(), expectedSig)) {
    return { valid: false };
  }

  return { valid: true, expiresAt };
}

export function parseCookieHeader(
  cookieHeader: string | undefined,
  cookieName: string,
): string | null {
  if (!cookieHeader) {
    return null;
  }

  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const eqIdx = pair.indexOf('=');
    if (eqIdx === -1) {
      continue;
    }
    const name = pair.slice(0, eqIdx).trim();
    if (name !== cookieName) {
      continue;
    }
    const value = pair.slice(eqIdx + 1).trim();
    return value.length > 0 ? value : null;
  }

  return null;
}

export function buildSessionSetCookieHeader(
  value: string,
  options: { maxAgeSec: number; secure: boolean },
): string {
  const parts = [
    `${ADMIN_SESSION_COOKIE_NAME}=${value}`,
    'HttpOnly',
    'SameSite=Strict',
    'Path=/',
    `Max-Age=${Math.max(0, Math.floor(options.maxAgeSec))}`,
  ];
  if (options.secure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function shouldUseSecureCookie(
  cookieSecureFlag: boolean,
  forwardedProtoHeader: string | undefined,
): boolean {
  if (cookieSecureFlag) {
    return true;
  }
  if (!forwardedProtoHeader) {
    return false;
  }
  const firstProto = forwardedProtoHeader.split(',')[0]?.trim().toLowerCase();
  return firstProto === 'https';
}

export interface LoginRateLimiterOptions {
  maxAttempts?: number;
  windowMs?: number;
  maxTrackedIps?: number;
  now?: () => number;
}

export type RateLimitCheckResult = { allowed: true } | { allowed: false; retryAfterSec: number };

export class LoginRateLimiter {
  private readonly maxAttempts: number;
  private readonly windowMs: number;
  private readonly maxTrackedIps: number;
  private readonly now: () => number;
  private readonly failures = new Map<string, number[]>();

  constructor(options: LoginRateLimiterOptions = {}) {
    this.maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_LOGIN_MAX_ATTEMPTS);
    this.windowMs = Math.max(1000, options.windowMs ?? DEFAULT_LOGIN_WINDOW_MS);
    this.maxTrackedIps = Math.max(1, options.maxTrackedIps ?? DEFAULT_LOGIN_MAX_TRACKED_IPS);
    this.now = options.now ?? (() => Date.now());
  }

  check(ip: string): RateLimitCheckResult {
    const nowMs = this.now();
    const active = this.prune(ip, nowMs);
    if (active.length < this.maxAttempts) {
      return { allowed: true };
    }
    const oldest = active[0] ?? nowMs;
    const retryAfterMs = Math.max(1, oldest + this.windowMs - nowMs);
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil(retryAfterMs / 1000)),
    };
  }

  recordFailure(ip: string): void {
    const nowMs = this.now();
    const active = this.prune(ip, nowMs);
    if (!this.failures.has(ip) && this.failures.size >= this.maxTrackedIps) {
      this.pruneExpiredEntries(nowMs);
      while (this.failures.size >= this.maxTrackedIps) {
        const oldestKey = this.failures.keys().next().value;
        if (oldestKey === undefined) {
          break;
        }
        this.failures.delete(oldestKey);
      }
    }
    active.push(nowMs);
    this.failures.delete(ip);
    this.failures.set(ip, active);
  }

  reset(ip: string): void {
    this.failures.delete(ip);
  }

  getTrackedIpCount(): number {
    return this.failures.size;
  }

  private pruneExpiredEntries(nowMs: number): void {
    const cutoff = nowMs - this.windowMs;
    for (const [key, timestamps] of this.failures.entries()) {
      const active = timestamps.filter((ts) => ts > cutoff);
      if (active.length === 0) {
        this.failures.delete(key);
      } else if (active.length !== timestamps.length) {
        this.failures.set(key, active);
      }
    }
  }

  private prune(ip: string, nowMs: number): number[] {
    const existing = this.failures.get(ip);
    if (!existing || existing.length === 0) {
      return [];
    }
    const cutoff = nowMs - this.windowMs;
    const active = existing.filter((ts) => ts > cutoff);
    if (active.length === 0) {
      this.failures.delete(ip);
      return [];
    }
    if (active.length !== existing.length) {
      this.failures.set(ip, active);
    }
    return active;
  }
}
