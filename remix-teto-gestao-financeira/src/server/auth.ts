import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type express from 'express';
import { validatePasswordStrength } from '../storage/repository.ts';
import type { DatabaseClient, DbSessionRow, DbUserRow } from './db.ts';

const scryptAsync = promisify(scrypt);

export const SESSION_COOKIE_NAME = 'teto_session';
export const SHORT_SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12h
export const REMEMBER_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30d
export const PASSWORD_RESET_TTL_MS = 30 * 60 * 1000; // 30m

export interface AuthSessionContext {
  user: DbUserRow;
  session: DbSessionRow;
  authSource: 'cookie' | 'bearer';
}

export async function hashPasswordScrypt(
  password: string,
  existingSalt?: string
): Promise<{ salt: string; hash: string }> {
  const salt = existingSalt ?? randomBytes(16).toString('hex');
  const derived = (await scryptAsync(password, salt, 64)) as Buffer;
  return { salt, hash: derived.toString('hex') };
}

export async function verifyPasswordScrypt(
  password: string,
  salt: string,
  expectedHex: string
): Promise<boolean> {
  if (!password || !salt || !expectedHex) return false;
  const derived = (await scryptAsync(password, salt, 64)) as Buffer;
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expectedBuf.length) return false;
  return timingSafeEqual(derived, expectedBuf);
}

export function generateOpaqueToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashOpaqueToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return result;

  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(rawVal);
    } catch {
      result[key] = rawVal;
    }
  }
  return result;
}

export function isHttpsRequest(req: express.Request): boolean {
  if (req.secure) return true;
  const forwardedProto = req.headers['x-forwarded-proto'];
  if (typeof forwardedProto === 'string') {
    return forwardedProto.split(',')[0]?.trim().toLowerCase() === 'https';
  }
  return false;
}

export function buildSessionCookieHeader(
  req: express.Request,
  token: string,
  maxAgeSeconds: number
): string {
  const base = `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; Path=/; Max-Age=${Math.max(
    0,
    Math.trunc(maxAgeSeconds)
  )}`;
  if (isHttpsRequest(req)) {
    return `${base}; Secure; SameSite=None; Partitioned`;
  }
  return `${base}; SameSite=Lax`;
}

export function buildClearSessionCookieHeader(req: express.Request): string {
  const base = `${SESSION_COOKIE_NAME}=; HttpOnly; Path=/; Max-Age=0`;
  if (isHttpsRequest(req)) {
    return `${base}; Secure; SameSite=None; Partitioned`;
  }
  return `${base}; SameSite=Lax`;
}

export function extractBearerOrCookieToken(req: express.Request): {
  token: string;
  authSource: 'bearer' | 'cookie';
} | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) {
      return { token: bearer, authSource: 'bearer' };
    }
  }

  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies[SESSION_COOKIE_NAME]?.trim();
  if (cookieToken) {
    return { token: cookieToken, authSource: 'cookie' };
  }

  return null;
}

/**
 * Proteção CSRF para mutações autenticadas exclusivamente por cookie em SPA/API:
 * exige cabeçalho customizado X-Requested-With ou Origin/Referer do mesmo host.
 */
export function isCookieMutationCsrfSafe(req: express.Request): boolean {
  const originHeader = req.headers.origin;
  const hostHeader = req.get('host');

  if (typeof originHeader === 'string' && originHeader !== 'null') {
    if (!hostHeader) return false;
    try {
      const originHost = new URL(originHeader).host;
      if (originHost !== hostHeader) {
        return false;
      }
    } catch {
      return false;
    }
  }

  const xrw = req.headers['x-requested-with'];
  if (typeof xrw === 'string' && xrw.toLowerCase() === 'xmlhttprequest') {
    return true;
  }

  if (typeof originHeader === 'string' && hostHeader) {
    try {
      return new URL(originHeader).host === hostHeader;
    } catch {
      return false;
    }
  }

  const referer = req.headers.referer;
  if (typeof referer === 'string' && hostHeader) {
    try {
      return new URL(referer).host === hostHeader;
    } catch {
      return false;
    }
  }

  return false;
}

export async function issueSession(
  db: DatabaseClient,
  userId: string,
  rememberMe: boolean
): Promise<{ rawToken: string; expiresAt: string; maxAgeSeconds: number }> {
  const rawToken = generateOpaqueToken();
  const tokenHash = hashOpaqueToken(rawToken);
  const ttlMs = rememberMe ? REMEMBER_SESSION_TTL_MS : SHORT_SESSION_TTL_MS;
  const expiresAt = new Date(Date.now() + ttlMs).toISOString();
  const sessionId = `sess_${Date.now()}_${randomBytes(6).toString('hex')}`;

  await db.createSession({
    id: sessionId,
    userId,
    tokenHash,
    rememberMe,
    expiresAt,
  });

  return {
    rawToken,
    expiresAt,
    maxAgeSeconds: Math.trunc(ttlMs / 1000),
  };
}

export async function authenticateDbSession(
  db: DatabaseClient,
  req: express.Request
): Promise<AuthSessionContext | null> {
  const extracted = extractBearerOrCookieToken(req);
  if (!extracted) return null;

  const tokenHash = hashOpaqueToken(extracted.token);
  const match = await db.findActiveSessionWithUser(tokenHash);
  if (!match) return null;

  await db.touchSession(match.session.id).catch(() => undefined);
  return {
    user: match.user,
    session: match.session,
    authSource: extracted.authSource,
  };
}

export interface PasswordResetRequestOutcome {
  ok: true;
  emailConfigured: boolean;
  deliveryMode: 'smtp-not-configured-preview' | 'smtp-not-configured-blocked' | 'smtp-queued';
  message: string;
  previewToken?: string;
  expiresInMinutes: number;
}

export async function requestPasswordReset(
  db: DatabaseClient,
  emailInput: string,
  options: { isProductionMode: boolean }
): Promise<PasswordResetRequestOutcome> {
  const email = emailInput.trim().toLowerCase();
  const smtpConfigured = Boolean(process.env.SMTP_HOST?.trim());
  const expiresInMinutes = 30;

  if (!smtpConfigured && options.isProductionMode) {
    return {
      ok: true,
      emailConfigured: false,
      deliveryMode: 'smtp-not-configured-blocked',
      expiresInMinutes,
      message:
        'O envio automático por e-mail (SMTP_HOST) não está configurado neste servidor de produção. Solicite suporte ao administrador.',
    };
  }

  const user = await db.findUserByEmail(email);
  if (!user) {
    return {
      ok: true,
      emailConfigured: smtpConfigured,
      deliveryMode: smtpConfigured ? 'smtp-queued' : 'smtp-not-configured-preview',
      expiresInMinutes,
      message: smtpConfigured
        ? 'Se este e-mail estiver cadastrado, enviaremos as instruções de redefinição.'
        : 'SMTP não configurado neste ambiente. Nenhum e-mail real foi enviado; verifique se o e-mail digitado corresponde a uma conta cadastrada.',
    };
  }

  const rawToken = generateOpaqueToken().slice(0, 24);
  const tokenHash = hashOpaqueToken(rawToken);
  const expiresAt = new Date(Date.now() + PASSWORD_RESET_TTL_MS).toISOString();
  const id = `rst_${Date.now()}_${randomBytes(4).toString('hex')}`;

  await db.createPasswordResetToken({
    id,
    userId: user.id,
    tokenHash,
    expiresAt,
  });

  await db.recordAuditEvent({
    userId: user.id,
    eventType: 'auth.password_reset_requested',
    metadata: { emailConfigured: smtpConfigured },
  });

  if (smtpConfigured) {
    return {
      ok: true,
      emailConfigured: true,
      deliveryMode: 'smtp-queued',
      expiresInMinutes,
      message:
        'Solicitação registrada. Caso seu provedor SMTP esteja conectado ao worker de disparo, verifique sua caixa de entrada.',
    };
  }

  return {
    ok: true,
    emailConfigured: false,
    deliveryMode: 'smtp-not-configured-preview',
    expiresInMinutes,
    previewToken: rawToken,
    message:
      'SMTP não configurado neste servidor: exibindo código de uso único apenas neste ambiente local para validar o fluxo real de redefinição de senha.',
  };
}

export async function executePasswordReset(
  db: DatabaseClient,
  tokenInput: string,
  newPassword: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  const token = tokenInput.trim();
  if (!token) {
    return { ok: false, error: 'Informe o código de recuperação.' };
  }

  const strength = validatePasswordStrength(newPassword);
  if (!strength.ok) {
    return { ok: false, error: strength.error };
  }

  const tokenHash = hashOpaqueToken(token);
  const consumed = await db.consumePasswordResetToken(tokenHash);
  if (!consumed) {
    return { ok: false, error: 'Código de recuperação inválido, expirado ou já utilizado.' };
  }

  const { salt, hash } = await hashPasswordScrypt(newPassword);
  await db.updateUserPassword(consumed.userId, hash, salt);
  await db.deleteUserSessions(consumed.userId);
  await db.recordAuditEvent({
    userId: consumed.userId,
    eventType: 'auth.password_reset_completed',
  });

  return { ok: true };
}
