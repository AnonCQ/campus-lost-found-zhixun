/**
 * Server-Side Authentication Store & Verification Service (Server-Only — Never Imported by Frontend)
 *
 * Implements:
 * 1. Real server-side password verification for the 5 preset campus accounts using per-account
 *    salted scrypt hashes (16-byte random salt + 64-byte derived key) and constant-time comparison,
 *    with a 5-consecutive-failure -> 60-second per-account lockout guard.
 * 2. Complete email verification code (OTP) lifecycle:
 *    - 6-digit cryptographically random code via crypto.randomInt
 *    - Stores ONLY salted scrypt hash server-side (10-minute expiry, max 5 attempts, 1 active code/email)
 *    - Real SMTP delivery via nodemailer configured strictly from environment Secrets:
 *      SMTP_HOST (default smtp.gmail.com), SMTP_PORT (default 465), SMTP_USER, SMTP_PASS
 *    - Honest unconfigured status when SMTP secrets are absent (no fake send, no bypass)
 */

import fs from 'fs';
import path from 'path';
import nodeCrypto from 'crypto';
import nodemailer from 'nodemailer';
import { SEED_USERS } from '../src/data/seedData.ts';
import type { UserProfile } from '../src/types/models.ts';

const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1 } as const;
const PASSWORD_KEY_LEN = 64;
const OTP_KEY_LEN = 32;

const MAX_CONSECUTIVE_PASSWORD_FAILURES = 5;
const PASSWORD_LOCKOUT_MS = 60 * 1000;

export const EMAIL_CODE_TTL_MS = 10 * 60 * 1000;
export const EMAIL_CODE_MAX_ATTEMPTS = 5;

export interface SaltedPasswordCredential {
  saltHex: string;
  hashHex: string;
}

/**
 * Precomputed per-account salted scrypt hashes for the 4 preset accounts (admin + 3 students).
 * Plaintext credentials never appear in source code or frontend bundles.
 */
export const PRESET_PASSWORD_CREDENTIALS: Record<string, SaltedPasswordCredential> = {
  admin_shx614519: {
    saltHex: '144b78805ac90693608527679a273fd0',
    hashHex:
      'ffcd4fd455d6c8a76fcfb67457e82b715b2a686e277fb6991b2cfa567a7a84083fee6a257b67526dddb27362781bedf64419033cb8b3a9c512c78b0daf012fcf',
  },
  student_he: {
    saltHex: 'f33473e1c77ea624018ddaa57cebee08',
    hashHex:
      '1d61b7084a29f26e5416af4ede5db022167cbe57f0c7ae459d6b678b2ef5272ca90f6e29b018f22a833ecbc889d0b9df4caded514776ea645468dbc1616874cc',
  },
  student_yang: {
    saltHex: 'bd8f4cc794b10bb376a0bdd30b8b8c35',
    hashHex:
      '208bc0ae78aef6cd4b29927b6c2a20d04de0ea6d5b60073775224baebf6759d2a477f9b940abad897474c1f8fc4fadc6cb8eac78ed735566c6746895f3740060',
  },
  student_liu: {
    saltHex: 'e2d478953e7569cb77032c6e02ed0892',
    hashHex:
      '49c4b748e4d22744fdcc409e7114e844e0f8d2d5d73f28afcbbdd2c6a94adc0ac0bc3a9e4a08d2e97732f79f9edc694ede4cb2f15dee14e92d25cd0711e3db90',
  },
};

const DUMMY_SALT_BUFFER = Buffer.from('00112233445566778899aabbccddeeff', 'hex');

interface PasswordLockoutState {
  consecutiveFailures: number;
  lockedUntilMs: number;
}

export interface EmailVerificationCodeRecord {
  uid: string;
  email: string;
  codeSaltHex: string;
  codeHashHex: string;
  expiresAtMs: number;
  attemptsRemaining: number;
  createdAtMs: number;
}

const passwordLockoutByKey = new Map<string, PasswordLockoutState>();
const activeEmailCodesByEmail = new Map<string, EmailVerificationCodeRecord>();

export interface RegisteredAccountRecord {
  uid: string;
  saltHex: string;
  hashHex: string;
  user: UserProfile;
  createdAt: string;
}

const REGISTERED_HASH_STORE_PATH = path.resolve(process.cwd(), '.zhixun_auth_hashes.json');
const registeredAccountsByUid = new Map<string, RegisteredAccountRecord>();

function loadRegisteredAccountsFromDisk(): void {
  try {
    if (!fs.existsSync(REGISTERED_HASH_STORE_PATH)) return;
    const raw = fs.readFileSync(REGISTERED_HASH_STORE_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return;
    for (const entry of parsed) {
      if (
        entry &&
        typeof entry.uid === 'string' &&
        /^student_reg_[a-zA-Z0-9]+$/.test(entry.uid) &&
        typeof entry.saltHex === 'string' &&
        typeof entry.hashHex === 'string' &&
        entry.user &&
        typeof entry.user.email === 'string'
      ) {
        registeredAccountsByUid.set(entry.uid, {
          uid: entry.uid,
          saltHex: entry.saltHex,
          hashHex: entry.hashHex,
          user: {
            ...entry.user,
            uid: entry.uid,
            role: 'student',
            isDemoRole: false,
          },
          createdAt: typeof entry.createdAt === 'string' ? entry.createdAt : new Date().toISOString(),
        });
      }
    }
  } catch (err) {
    console.warn('[AuthStore] Failed to load registered hash store:', err);
  }
}

function persistRegisteredAccountsToDisk(): void {
  try {
    const records = Array.from(registeredAccountsByUid.values());
    fs.writeFileSync(REGISTERED_HASH_STORE_PATH, JSON.stringify(records, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
  } catch (err) {
    console.warn('[AuthStore] Failed to persist registered hash store:', err);
  }
}

loadRegisteredAccountsFromDisk();

export function hydrateRegisteredAccount(record: RegisteredAccountRecord): void {
  if (!record?.uid || !record.saltHex || !record.hashHex || !record.user) return;
  registeredAccountsByUid.set(record.uid, {
    ...record,
    user: {
      ...record.user,
      uid: record.uid,
      role: 'student',
      isDemoRole: false,
    },
  });
}

export function getRegisteredAccountRecord(uid: string): RegisteredAccountRecord | undefined {
  return registeredAccountsByUid.get(uid);
}

export function getAllCampusUsers(): UserProfile[] {
  const registeredUsers = Array.from(registeredAccountsByUid.values()).map((r) => r.user);
  return [...SEED_USERS, ...registeredUsers];
}

export function normalizeIdentifier(raw: string): string {
  return String(raw || '').trim().toLowerCase();
}

export function findPresetUserByAccountIdentifier(accountInput: string): UserProfile | undefined {
  const normalized = normalizeIdentifier(accountInput);
  if (!normalized) return undefined;
  const normalizedDigits = normalized.replace(/[\s\-()]/g, '').replace(/^\+?86/, '');

  return getAllCampusUsers().find((u) => {
    const candidates = [u.studentId, u.displayName, u.email, u.phone, u.uid]
      .filter((v): v is string => Boolean(v))
      .map((v) => v.trim().toLowerCase());
    if (candidates.includes(normalized)) return true;
    if (normalizedDigits && u.phone) {
      const userDigits = u.phone.replace(/[\s\-()]/g, '').replace(/^\+?86/, '');
      if (userDigits === normalizedDigits) return true;
    }
    return false;
  });
}

export function findPresetUserByEmail(emailInput: string): UserProfile | undefined {
  const normalized = normalizeIdentifier(emailInput);
  if (!normalized) return undefined;
  return getAllCampusUsers().find((u) => u.email.trim().toLowerCase() === normalized);
}

function timingSafeHexEqual(hexA: string, hexB: string): boolean {
  const bufA = Buffer.from(hexA, 'hex');
  const bufB = Buffer.from(hexB, 'hex');
  if (bufA.length !== bufB.length) return false;
  return nodeCrypto.timingSafeEqual(bufA, bufB);
}

function deriveScryptHex(secret: string, saltHex: string, keyLen: number): string {
  const saltBuf = Buffer.from(saltHex, 'hex');
  return nodeCrypto.scryptSync(secret, saltBuf, keyLen, SCRYPT_OPTIONS).toString('hex');
}

export type PasswordLoginResult =
  | { ok: true; status: 200; user: UserProfile }
  | {
      ok: false;
      status: 400 | 401 | 429;
      code: 'EMPTY_ACCOUNT' | 'EMPTY_PASSWORD' | 'INVALID_CREDENTIALS' | 'ACCOUNT_LOCKED';
      error: string;
      lockedSecondsRemaining?: number;
      failuresRemaining?: number;
    };

/**
 * Verifies account + password against the server-side salted scrypt credential store.
 * Enforces 5 consecutive failures -> 60-second per-account lockout.
 */
export function verifyPasswordLogin(
  accountInput: string,
  passwordInput: string,
  nowMs: number = Date.now()
): PasswordLoginResult {
  const trimmedAccount = String(accountInput || '').trim();
  const rawPassword = typeof passwordInput === 'string' ? passwordInput : '';

  if (!trimmedAccount) {
    return {
      ok: false,
      status: 400,
      code: 'EMPTY_ACCOUNT',
      error: '请输入账号 ID、手机号或邮箱',
    };
  }

  if (!rawPassword.trim()) {
    return {
      ok: false,
      status: 400,
      code: 'EMPTY_PASSWORD',
      error: '请输入登录密码',
    };
  }

  const matchedUser = findPresetUserByAccountIdentifier(trimmedAccount);
  const lockoutKey = matchedUser
    ? matchedUser.uid
    : `unknown:${normalizeIdentifier(trimmedAccount)}`;

  const existingLock = passwordLockoutByKey.get(lockoutKey);
  if (existingLock && existingLock.lockedUntilMs > nowMs) {
    const remainingSec = Math.max(1, Math.ceil((existingLock.lockedUntilMs - nowMs) / 1000));
    return {
      ok: false,
      status: 429,
      code: 'ACCOUNT_LOCKED',
      lockedSecondsRemaining: remainingSec,
      error: `该账号连续输错密码次数过多，请 ${remainingSec} 秒后再试`,
    };
  }

  // Reset expired lockout window before checking credentials
  if (existingLock && existingLock.lockedUntilMs > 0 && existingLock.lockedUntilMs <= nowMs) {
    passwordLockoutByKey.delete(lockoutKey);
  }

  const cred: SaltedPasswordCredential | undefined = matchedUser
    ? PRESET_PASSWORD_CREDENTIALS[matchedUser.uid] || registeredAccountsByUid.get(matchedUser.uid)
    : undefined;
  let passwordMatched = false;

  if (cred) {
    const derivedHex = deriveScryptHex(rawPassword, cred.saltHex, PASSWORD_KEY_LEN);
    passwordMatched = timingSafeHexEqual(derivedHex, cred.hashHex);
  } else {
    // Constant-work dummy scrypt to minimize timing differences for nonexistent accounts
    nodeCrypto.scryptSync(rawPassword, DUMMY_SALT_BUFFER, PASSWORD_KEY_LEN, SCRYPT_OPTIONS);
    passwordMatched = false;
  }

  if (!matchedUser || !passwordMatched) {
    const prevFailures = passwordLockoutByKey.get(lockoutKey)?.consecutiveFailures || 0;
    const nextFailures = prevFailures + 1;
    if (nextFailures >= MAX_CONSECUTIVE_PASSWORD_FAILURES) {
      passwordLockoutByKey.set(lockoutKey, {
        consecutiveFailures: nextFailures,
        lockedUntilMs: nowMs + PASSWORD_LOCKOUT_MS,
      });
      return {
        ok: false,
        status: 429,
        code: 'ACCOUNT_LOCKED',
        lockedSecondsRemaining: Math.ceil(PASSWORD_LOCKOUT_MS / 1000),
        error: '连续输错密码 5 次，该账号已锁定 60 秒，请稍后再试',
      };
    }

    passwordLockoutByKey.set(lockoutKey, {
      consecutiveFailures: nextFailures,
      lockedUntilMs: 0,
    });
    return {
      ok: false,
      status: 401,
      code: 'INVALID_CREDENTIALS',
      failuresRemaining: MAX_CONSECUTIVE_PASSWORD_FAILURES - nextFailures,
      error: '账号或密码不正确',
    };
  }

  passwordLockoutByKey.delete(lockoutKey);
  return {
    ok: true,
    status: 200,
    user: matchedUser,
  };
}

function stripWrappingQuotes(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function inferDefaultSmtpHost(userEmail: string): string {
  const lower = userEmail.toLowerCase();
  if (lower.endsWith('@163.com')) return 'smtp.163.com';
  if (lower.endsWith('@126.com')) return 'smtp.126.com';
  if (lower.endsWith('@qq.com')) return 'smtp.qq.com';
  return 'smtp.gmail.com';
}

export function getSmtpConfiguration(): {
  host: string;
  port: number;
  user: string;
  pass: string;
  configured: boolean;
} {
  const user = stripWrappingQuotes(process.env.SMTP_USER || '');
  const rawHost = stripWrappingQuotes(process.env.SMTP_HOST || '');
  const host = rawHost || inferDefaultSmtpHost(user);
  const parsedPort = Number(stripWrappingQuotes(process.env.SMTP_PORT || '465'));
  const port = Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 465;
  const rawPass = stripWrappingQuotes(process.env.SMTP_PASS || '');
  // Google App Passwords are displayed as 4x4 space-separated groups; strip internal spaces for Gmail SMTP
  const pass = host.toLowerCase().includes('gmail.com')
    ? rawPass.replace(/\s+/g, '')
    : rawPass;
  return {
    host,
    port,
    user,
    pass,
    configured: Boolean(user && pass),
  };
}

/**
 * Generates a 6-digit OTP and stores ONLY its salted scrypt hash server-side.
 * Overwrites any previous active code for the same email.
 */
export function issueEmailVerificationCodeRecord(
  user: UserProfile,
  nowMs: number = Date.now()
): { code: string; record: EmailVerificationCodeRecord } {
  const normalizedEmail = normalizeIdentifier(user.email);
  const code = String(nodeCrypto.randomInt(100000, 1000000));
  const codeSaltHex = nodeCrypto.randomBytes(16).toString('hex');
  const codeHashHex = deriveScryptHex(code, codeSaltHex, OTP_KEY_LEN);

  const record: EmailVerificationCodeRecord = {
    uid: user.uid,
    email: normalizedEmail,
    codeSaltHex,
    codeHashHex,
    expiresAtMs: nowMs + EMAIL_CODE_TTL_MS,
    attemptsRemaining: EMAIL_CODE_MAX_ATTEMPTS,
    createdAtMs: nowMs,
  };

  // One active code per email: overwriting immediately invalidates any prior code
  activeEmailCodesByEmail.set(normalizedEmail, record);
  return { code, record };
}

export function getActiveEmailCodeRecord(
  emailInput: string
): EmailVerificationCodeRecord | undefined {
  return activeEmailCodesByEmail.get(normalizeIdentifier(emailInput));
}

export function clearActiveEmailCodeRecord(emailInput: string): void {
  activeEmailCodesByEmail.delete(normalizeIdentifier(emailInput));
}

export type SendEmailCodeResult =
  | {
      ok: true;
      status: 200;
      message: string;
      expiresInSeconds: number;
    }
  | {
      ok: false;
      status: 400 | 404 | 422 | 502;
      code: 'INVALID_EMAIL' | 'EMAIL_NOT_BOUND' | 'SMTP_NOT_CONFIGURED' | 'SMTP_SEND_FAILED';
      error: string;
    };

/**
 * Full real email verification code request handler:
 * 1. Validates email format and binding to one of the 5 preset accounts
 * 2. Checks SMTP secrets (SMTP_HOST / SMTP_PORT / SMTP_USER / SMTP_PASS); if missing, returns honest unconfigured error (HTTP 422 so reverse proxies preserve the JSON body)
 * 3. Generates 6-digit OTP, stores ONLY its salted hash server-side (10 min TTL, max 5 attempts, invalidates prior code)
 * 4. Sends the code via nodemailer SMTP transport
 */
export async function sendEmailVerificationCode(
  emailInput: string
): Promise<SendEmailCodeResult> {
  const normalizedEmail = normalizeIdentifier(emailInput);
  if (!normalizedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_EMAIL',
      error: '请输入有效的校园邮箱地址',
    };
  }

  const matchedUser = findPresetUserByEmail(normalizedEmail);
  if (!matchedUser) {
    return {
      ok: false,
      status: 404,
      code: 'EMAIL_NOT_BOUND',
      error: '该邮箱未绑定账号',
    };
  }

  const smtp = getSmtpConfiguration();
  if (!smtp.configured) {
    return {
      ok: false,
      status: 422,
      code: 'SMTP_NOT_CONFIGURED',
      error: '邮箱验证码暂未开通（邮件服务未配置）',
    };
  }

  const { code } = issueEmailVerificationCodeRecord(matchedUser);

  try {
    const transporter = nodemailer.createTransport({
      host: smtp.host,
      port: smtp.port,
      secure: smtp.port === 465,
      auth: {
        user: smtp.user,
        pass: smtp.pass,
      },
    });

    await transporter.sendMail({
      from: `"智寻校园" <${smtp.user}>`,
      to: matchedUser.email,
      subject: '【智寻校园】登录邮箱验证码',
      text: `您好，${matchedUser.displayName}：\n\n您正在使用邮箱验证码登录「智寻校园」，本次验证码为：${code}\n\n验证码 10 分钟内有效，最多可验证 5 次，请勿向他人泄露。如非本人操作请忽略此邮件。`,
      html: `<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 480px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 16px;">
        <h2 style="margin: 0 0 12px; color: #0B2149;">智寻校园 · 登录验证码</h2>
        <p style="color: #475569; font-size: 14px;">您好，<strong>${matchedUser.displayName}</strong>：</p>
        <p style="color: #475569; font-size: 14px;">您正在通过邮箱验证码登录校园失物招领平台，本次验证码为：</p>
        <div style="margin: 20px 0; padding: 14px 20px; background: #FFF8F3; border: 1px solid #FED7AA; border-radius: 12px; font-size: 28px; font-weight: 800; letter-spacing: 6px; text-align: center; color: #0B2149;">${code}</div>
        <p style="color: #64748b; font-size: 12px;">该验证码 <strong>10 分钟</strong> 内有效，最多允许核验 <strong>5 次</strong>，重新获取将使旧验证码立即失效。</p>
      </div>`,
    });

    return {
      ok: true,
      status: 200,
      message: '验证码已发送至绑定邮箱，10 分钟内有效',
      expiresInSeconds: Math.floor(EMAIL_CODE_TTL_MS / 1000),
    };
  } catch (err: any) {
    // Do not retain an undelivered code record
    activeEmailCodesByEmail.delete(normalizedEmail);
    const errCode = typeof err?.code === 'string' ? err.code : '';
    const responseCode = typeof err?.responseCode === 'number' ? err.responseCode : 0;
    const errMsg = err instanceof Error ? err.message : String(err);
    console.error('[Auth SMTP Error] Failed to deliver verification code:', errCode, responseCode, errMsg);

    let safeReason = '请稍后重试或检查 SMTP 配置';
    if (errCode === 'EAUTH' || responseCode === 535 || responseCode === 534) {
      safeReason = `SMTP 账号或授权码/应用专用密码认证失败（${smtp.host}:${smtp.port}，错误码 ${responseCode || errCode}）`;
    } else if (responseCode === 554 || responseCode === 550) {
      safeReason = `发件邮箱服务商拒收该邮件（${smtp.host}，错误码 ${responseCode}）`;
    } else if (['ENOTFOUND', 'ECONNECTION', 'ETIMEDOUT', 'ECONNREFUSED', 'ESOCKET'].includes(errCode)) {
      safeReason = `无法连接 SMTP 服务器（${smtp.host}:${smtp.port}，错误码 ${errCode}）`;
    } else if (errCode || responseCode) {
      safeReason = `SMTP 服务异常（${smtp.host}:${smtp.port}，错误码 ${responseCode || errCode}）`;
    }

    return {
      ok: false,
      status: 502,
      code: 'SMTP_SEND_FAILED',
      error: `邮件发送失败：${safeReason}`,
    };
  }
}

export type VerifyEmailCodeResult =
  | { ok: true; status: 200; user: UserProfile }
  | {
      ok: false;
      status: 400 | 401 | 404 | 429;
      code:
        | 'INVALID_EMAIL'
        | 'EMAIL_NOT_BOUND'
        | 'INVALID_CODE_FORMAT'
        | 'CODE_NOT_FOUND'
        | 'CODE_EXPIRED'
        | 'ATTEMPTS_EXHAUSTED'
        | 'INVALID_CODE';
      error: string;
      attemptsRemaining?: number;
    };

/**
 * Verifies an email + 6-digit code against the server-side hashed OTP record.
 * Enforces 10-minute expiration, max 5 attempts, decrement on mismatch, and single-use deletion on success.
 */
export function verifyEmailCodeLogin(
  emailInput: string,
  codeInput: string,
  nowMs: number = Date.now()
): VerifyEmailCodeResult {
  const normalizedEmail = normalizeIdentifier(emailInput);
  const trimmedCode = String(codeInput || '').trim();

  if (!normalizedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_EMAIL',
      error: '请输入有效的校园邮箱地址',
    };
  }

  const matchedUser = findPresetUserByEmail(normalizedEmail);
  if (!matchedUser) {
    return {
      ok: false,
      status: 404,
      code: 'EMAIL_NOT_BOUND',
      error: '该邮箱未绑定账号',
    };
  }

  if (!/^\d{6}$/.test(trimmedCode)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_CODE_FORMAT',
      error: '请输入 6 位数字验证码',
    };
  }

  const record = activeEmailCodesByEmail.get(normalizedEmail);
  if (!record) {
    return {
      ok: false,
      status: 400,
      code: 'CODE_NOT_FOUND',
      error: '验证码不存在或已失效，请先获取验证码',
    };
  }

  if (nowMs > record.expiresAtMs) {
    activeEmailCodesByEmail.delete(normalizedEmail);
    return {
      ok: false,
      status: 400,
      code: 'CODE_EXPIRED',
      error: '验证码已过期，请重新获取',
    };
  }

  if (record.attemptsRemaining <= 0) {
    activeEmailCodesByEmail.delete(normalizedEmail);
    return {
      ok: false,
      status: 429,
      code: 'ATTEMPTS_EXHAUSTED',
      attemptsRemaining: 0,
      error: '验证码错误次数已达上限，请重新获取',
    };
  }

  const derivedHex = deriveScryptHex(trimmedCode, record.codeSaltHex, OTP_KEY_LEN);
  const matched = timingSafeHexEqual(derivedHex, record.codeHashHex);

  if (!matched) {
    record.attemptsRemaining -= 1;
    if (record.attemptsRemaining <= 0) {
      activeEmailCodesByEmail.delete(normalizedEmail);
      return {
        ok: false,
        status: 429,
        code: 'ATTEMPTS_EXHAUSTED',
        attemptsRemaining: 0,
        error: '验证码错误次数已达上限，请重新获取',
      };
    }
    return {
      ok: false,
      status: 401,
      code: 'INVALID_CODE',
      attemptsRemaining: record.attemptsRemaining,
      error: `验证码不正确，还可尝试 ${record.attemptsRemaining} 次`,
    };
  }

  // Single-use: immediately consume and delete active OTP record
  activeEmailCodesByEmail.delete(normalizedEmail);
  return {
    ok: true,
    status: 200,
    user: matchedUser,
  };
}

// ============================================================================
// Server-Side SMS Verification Code (Phone OTP) Lifecycle
// ============================================================================

export interface SmsVerificationCodeRecord {
  uid: string;
  phone: string;
  codeSaltHex: string;
  codeHashHex: string;
  expiresAtMs: number;
  attemptsRemaining: number;
  createdAtMs: number;
}

const activeSmsCodesByPhone = new Map<string, SmsVerificationCodeRecord>();

export function normalizePhone(raw: string): string {
  return String(raw || '').replace(/[\s\-()]/g, '').trim();
}

export function findPresetUserByPhone(phoneInput: string): UserProfile | undefined {
  const normalized = normalizePhone(phoneInput);
  if (!normalized) return undefined;
  return getAllCampusUsers().find((u) => normalizePhone(u.phone || '') === normalized);
}

export interface RegisterCampusAccountInput {
  displayName?: unknown;
  studentId?: unknown;
  email?: unknown;
  phone?: unknown;
  department?: unknown;
  className?: unknown;
  password?: unknown;
}

export type RegisterCampusAccountResult =
  | {
      ok: true;
      status: 201;
      user: UserProfile;
      credentialRecord: RegisteredAccountRecord;
    }
  | {
      ok: false;
      status: 400 | 409;
      code:
        | 'INVALID_NAME'
        | 'INVALID_STUDENT_ID'
        | 'INVALID_EMAIL'
        | 'INVALID_PHONE'
        | 'INVALID_PASSWORD'
        | 'EMAIL_EXISTS'
        | 'STUDENT_ID_EXISTS'
        | 'PHONE_EXISTS';
      error: string;
    };

/**
 * Registers a new campus student account with strict server-side input validation,
 * uniqueness checks (against preset, registered, and live Firestore users),
 * and salted scrypt password hashing (never storing plaintext passwords).
 */
export function registerCampusAccount(
  input: RegisterCampusAccountInput,
  liveFirestoreUsers: UserProfile[] = []
): RegisterCampusAccountResult {
  const displayName = String(input.displayName ?? '').trim();
  const studentId = String(input.studentId ?? '').trim();
  const email = normalizeIdentifier(String(input.email ?? ''));
  const phoneRaw = String(input.phone ?? '').trim();
  const phone = phoneRaw ? normalizePhone(phoneRaw) : '';
  const department = String(input.department ?? '').trim().slice(0, 60) || '计算机科学与技术学院';
  const className = String(input.className ?? '').trim().slice(0, 60) || '校园同学';
  const password = typeof input.password === 'string' ? input.password : '';

  if (!displayName || displayName.length < 1 || displayName.length > 30) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_NAME',
      error: '请输入 1～30 个字的姓名或昵称',
    };
  }

  if (!/^[a-zA-Z0-9_-]{4,24}$/.test(studentId)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_STUDENT_ID',
      error: '学号需为 4～24 位字母、数字、下划线或连字符',
    };
  }

  if (!email || email.length > 128 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_EMAIL',
      error: '请输入有效的邮箱地址',
    };
  }

  if (phone && !/^1[3-9]\d{9}$/.test(phone)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_PHONE',
      error: '请输入有效的 11 位手机号（或留空选填）',
    };
  }

  if (password.length < 6 || password.length > 64) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_PASSWORD',
      error: '登录密码长度需为 6～64 位',
    };
  }

  const allKnownUsers = [...getAllCampusUsers(), ...liveFirestoreUsers];

  if (allKnownUsers.some((u) => normalizeIdentifier(u.email) === email)) {
    return {
      ok: false,
      status: 409,
      code: 'EMAIL_EXISTS',
      error: '该邮箱已被注册，请直接登录或更换邮箱',
    };
  }

  if (
    allKnownUsers.some(
      (u) => u.studentId && normalizeIdentifier(u.studentId) === normalizeIdentifier(studentId)
    )
  ) {
    return {
      ok: false,
      status: 409,
      code: 'STUDENT_ID_EXISTS',
      error: '该学号已被注册，请直接登录或核对学号',
    };
  }

  if (phone && allKnownUsers.some((u) => u.phone && normalizePhone(u.phone) === phone)) {
    return {
      ok: false,
      status: 409,
      code: 'PHONE_EXISTS',
      error: '该手机号已被注册，请直接登录或更换手机号',
    };
  }

  const nowIso = new Date().toISOString();
  const uid = `student_reg_${nodeCrypto.randomBytes(6).toString('hex')}`;
  const saltHex = nodeCrypto.randomBytes(16).toString('hex');
  const hashHex = deriveScryptHex(password, saltHex, PASSWORD_KEY_LEN);

  const newUser: UserProfile = {
    uid,
    email,
    displayName,
    role: 'student',
    ...(phone ? { phone } : {}),
    studentId,
    department,
    className,
    bio: '新加入智寻校园的同学，一起让寻物更安心。',
    walletBalance: 100,
    walletTransactions: [],
    reviews: [],
    browsedItemIds: [],
    readNotificationIds: [],
    darkMode: false,
    pushNotifyEnabled: true,
    isDemoRole: false,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  const credentialRecord: RegisteredAccountRecord = {
    uid,
    saltHex,
    hashHex,
    user: newUser,
    createdAt: nowIso,
  };

  registeredAccountsByUid.set(uid, credentialRecord);
  persistRegisteredAccountsToDisk();

  return {
    ok: true,
    status: 201,
    user: newUser,
    credentialRecord,
  };
}

function isSafeExternalHttpsUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '0.0.0.0' ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      host.startsWith('169.254.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
      host.endsWith('.internal') ||
      host.endsWith('.local')
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function getSmsConfiguration(): {
  providerUrl: string;
  apiKey: string;
  configured: boolean;
} {
  const providerUrl = (process.env.SMS_PROVIDER_URL || '').trim();
  const apiKey = (process.env.SMS_API_KEY || '').trim();
  const configured = Boolean(providerUrl && apiKey && isSafeExternalHttpsUrl(providerUrl));
  return {
    providerUrl,
    apiKey,
    configured,
  };
}

export type SendSmsCodeResult =
  | {
      ok: true;
      status: 200;
      message: string;
      expiresInSeconds: number;
    }
  | {
      ok: false;
      status: 400 | 404 | 422 | 502;
      code: 'INVALID_PHONE' | 'PHONE_NOT_BOUND' | 'SMS_NOT_CONFIGURED' | 'SMS_SEND_FAILED';
      error: string;
    };

export async function sendSmsVerificationCode(
  phoneInput: string
): Promise<SendSmsCodeResult> {
  const normalizedPhone = normalizePhone(phoneInput);
  if (!/^1[3-9]\d{9}$/.test(normalizedPhone)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_PHONE',
      error: '请输入有效的 11 位中国大陆手机号',
    };
  }

  const matchedUser = findPresetUserByPhone(normalizedPhone);
  if (!matchedUser) {
    return {
      ok: false,
      status: 404,
      code: 'PHONE_NOT_BOUND',
      error: '该手机号未绑定校园账号',
    };
  }

  const sms = getSmsConfiguration();
  if (!sms.configured) {
    return {
      ok: false,
      status: 422,
      code: 'SMS_NOT_CONFIGURED',
      error: '手机短信验证码暂未开通（短信服务未配置）',
    };
  }

  const code = String(nodeCrypto.randomInt(100000, 1000000));
  const codeSaltHex = nodeCrypto.randomBytes(16).toString('hex');
  const codeHashHex = deriveScryptHex(code, codeSaltHex, OTP_KEY_LEN);
  const nowMs = Date.now();

  activeSmsCodesByPhone.set(normalizedPhone, {
    uid: matchedUser.uid,
    phone: normalizedPhone,
    codeSaltHex,
    codeHashHex,
    expiresAtMs: nowMs + EMAIL_CODE_TTL_MS,
    attemptsRemaining: EMAIL_CODE_MAX_ATTEMPTS,
    createdAtMs: nowMs,
  });

  try {
    const resp = await fetch(sms.providerUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sms.apiKey}`,
      },
      body: JSON.stringify({
        phone: normalizedPhone,
        code,
        template: 'campus_login_otp',
        ttlMinutes: 10,
      }),
    });
    if (!resp.ok) {
      throw new Error(`SMS provider returned HTTP ${resp.status}`);
    }
    return {
      ok: true,
      status: 200,
      message: '验证码已发送至绑定手机号，10 分钟内有效',
      expiresInSeconds: Math.floor(EMAIL_CODE_TTL_MS / 1000),
    };
  } catch (err) {
    activeSmsCodesByPhone.delete(normalizedPhone);
    const errMsg = err instanceof Error ? err.message : String(err);
    console.error('[Auth SMS Error] Failed to deliver verification code:', errMsg);
    return {
      ok: false,
      status: 502,
      code: 'SMS_SEND_FAILED',
      error: '短信发送失败，请稍后重试或改用密码登录',
    };
  }
}

export type VerifySmsCodeResult =
  | { ok: true; status: 200; user: UserProfile }
  | {
      ok: false;
      status: 400 | 401 | 404 | 429;
      code:
        | 'INVALID_PHONE'
        | 'PHONE_NOT_BOUND'
        | 'INVALID_CODE_FORMAT'
        | 'CODE_NOT_FOUND'
        | 'CODE_EXPIRED'
        | 'ATTEMPTS_EXHAUSTED'
        | 'INVALID_CODE';
      error: string;
      attemptsRemaining?: number;
    };

export function verifySmsCodeLogin(
  phoneInput: string,
  codeInput: string,
  nowMs: number = Date.now()
): VerifySmsCodeResult {
  const normalizedPhone = normalizePhone(phoneInput);
  const trimmedCode = String(codeInput || '').trim();

  if (!/^1[3-9]\d{9}$/.test(normalizedPhone)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_PHONE',
      error: '请输入有效的 11 位中国大陆手机号',
    };
  }

  const matchedUser = findPresetUserByPhone(normalizedPhone);
  if (!matchedUser) {
    return {
      ok: false,
      status: 404,
      code: 'PHONE_NOT_BOUND',
      error: '该手机号未绑定校园账号',
    };
  }

  if (!/^\d{6}$/.test(trimmedCode)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_CODE_FORMAT',
      error: '请输入 6 位数字验证码',
    };
  }

  const record = activeSmsCodesByPhone.get(normalizedPhone);
  if (!record) {
    return {
      ok: false,
      status: 400,
      code: 'CODE_NOT_FOUND',
      error: '验证码不存在或已失效，请先获取验证码',
    };
  }

  if (nowMs > record.expiresAtMs) {
    activeSmsCodesByPhone.delete(normalizedPhone);
    return {
      ok: false,
      status: 400,
      code: 'CODE_EXPIRED',
      error: '验证码已过期，请重新获取',
    };
  }

  if (record.attemptsRemaining <= 0) {
    activeSmsCodesByPhone.delete(normalizedPhone);
    return {
      ok: false,
      status: 429,
      code: 'ATTEMPTS_EXHAUSTED',
      attemptsRemaining: 0,
      error: '验证码错误次数已达上限，请重新获取',
    };
  }

  const derivedHex = deriveScryptHex(trimmedCode, record.codeSaltHex, OTP_KEY_LEN);
  const matched = timingSafeHexEqual(derivedHex, record.codeHashHex);

  if (!matched) {
    record.attemptsRemaining -= 1;
    if (record.attemptsRemaining <= 0) {
      activeSmsCodesByPhone.delete(normalizedPhone);
      return {
        ok: false,
        status: 429,
        code: 'ATTEMPTS_EXHAUSTED',
        attemptsRemaining: 0,
        error: '验证码错误次数已达上限，请重新获取',
      };
    }
    return {
      ok: false,
      status: 401,
      code: 'INVALID_CODE',
      attemptsRemaining: record.attemptsRemaining,
      error: `验证码不正确，还可尝试 ${record.attemptsRemaining} 次`,
    };
  }

  activeSmsCodesByPhone.delete(normalizedPhone);
  return {
    ok: true,
    status: 200,
    user: matchedUser,
  };
}

// ============================================================================
// Server-Side Signed Session Token (HMAC-SHA256) & Constant-Time Helpers
// ============================================================================

export interface CampusSessionPayload {
  uid: string;
  email: string;
  role: 'admin' | 'student';
  displayName: string;
  iat: number;
  exp: number;
}

const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const SESSION_HMAC_SECRET =
  (process.env.SESSION_SECRET || '').trim() ||
  nodeCrypto
    .createHash('sha256')
    .update('zhixun_campus_hmac_v1_gen-lang-client-0274035340_1:891227731546:web:cc48f1f56c54251ca511fd')
    .digest('hex');

export function issueCampusSessionToken(
  user: Pick<UserProfile, 'uid' | 'email' | 'role' | 'displayName'>,
  nowMs: number = Date.now()
): string {
  const payload: CampusSessionPayload = {
    uid: String(user.uid || '').trim(),
    email: String(user.email || '').trim(),
    role: user.role === 'admin' ? 'admin' : 'student',
    displayName: String(user.displayName || '').trim(),
    iat: nowMs,
    exp: nowMs + SESSION_TTL_MS,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sigHex = nodeCrypto
    .createHmac('sha256', SESSION_HMAC_SECRET)
    .update(payloadB64)
    .digest('hex');
  return `zxs1.${payloadB64}.${sigHex}`;
}

export function verifyCampusSessionToken(
  rawToken: string | undefined | null,
  nowMs: number = Date.now()
): CampusSessionPayload | null {
  if (!rawToken || typeof rawToken !== 'string') return null;
  const trimmed = rawToken.trim();
  const parts = trimmed.split('.');
  if (parts.length !== 3 || parts[0] !== 'zxs1') return null;
  const [, payloadB64, sigHex] = parts;
  if (!payloadB64 || !sigHex || !/^[0-9a-f]{64}$/i.test(sigHex)) return null;

  const expectedSigHex = nodeCrypto
    .createHmac('sha256', SESSION_HMAC_SECRET)
    .update(payloadB64)
    .digest('hex');
  if (!timingSafeHexEqual(sigHex.toLowerCase(), expectedSigHex.toLowerCase())) {
    return null;
  }

  try {
    const jsonStr = Buffer.from(payloadB64, 'base64url').toString('utf8');
    const parsed = JSON.parse(jsonStr) as CampusSessionPayload;
    if (
      !parsed ||
      typeof parsed.uid !== 'string' ||
      !parsed.uid ||
      (parsed.role !== 'admin' && parsed.role !== 'student') ||
      typeof parsed.exp !== 'number' ||
      parsed.exp <= nowMs
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function extractVerifiedSessionFromHeaders(headers: {
  authorization?: string;
  cookie?: string;
  'x-campus-session'?: string | string[];
}): CampusSessionPayload | null {
  const customHeader = headers['x-campus-session'];
  const headerToken = Array.isArray(customHeader) ? customHeader[0] : customHeader;
  if (headerToken) {
    const verified = verifyCampusSessionToken(headerToken);
    if (verified) return verified;
  }

  const authHeader = headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const bearerToken = authHeader.slice(7).trim();
    const verified = verifyCampusSessionToken(bearerToken);
    if (verified) return verified;
  }

  const rawCookie = headers.cookie || '';
  if (rawCookie) {
    const match = rawCookie.match(/(?:^|;\s*)campus_session=([^;]+)/);
    if (match?.[1]) {
      try {
        const decoded = decodeURIComponent(match[1].trim());
        const verified = verifyCampusSessionToken(decoded);
        if (verified) return verified;
      } catch {
        // Ignore malformed cookie
      }
    }
  }

  return null;
}

export function timingSafeStringEqual(strA: string, strB: string): boolean {
  const hashA = nodeCrypto.createHash('sha256').update(String(strA)).digest();
  const hashB = nodeCrypto.createHash('sha256').update(String(strB)).digest();
  return nodeCrypto.timingSafeEqual(hashA, hashB) && String(strA).length === String(strB).length;
}


