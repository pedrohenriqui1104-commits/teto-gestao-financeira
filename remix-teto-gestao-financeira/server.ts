import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GoogleGenAI, Type } from '@google/genai';
import {
  analyzeFinancialRisks,
  calculateCategoryBreakdown,
  calculateDailyCeiling,
  calculateReserveBalanceCents,
  expandTransactionsThroughDate,
  getUpcomingCommitments,
} from './src/domain/ceilingEngine.ts';
import {
  addMonthsISO,
  getPeriodRangeForReference,
  getTodayISO,
} from './src/domain/formatters.ts';
import {
  interpretAssistantPrompt,
  MAX_SIMULATION_CENTS,
  validateGeminiSimulationResponse,
  type PromptInterpretation,
} from './src/domain/promptInterpreter.ts';
import type { PublicAccountSummary, WorkspaceState } from './src/domain/types.ts';
import { createEmptyWorkspace } from './src/data/seedData.ts';
import {
  inspectAndRecoverWorkspace,
  validatePasswordStrength,
} from './src/storage/repository.ts';
import {
  authenticateDbSession,
  buildClearSessionCookieHeader,
  buildSessionCookieHeader,
  executePasswordReset,
  extractBearerOrCookieToken,
  hashOpaqueToken,
  hashPasswordScrypt,
  isCookieMutationCsrfSafe,
  issueSession,
  requestPasswordReset,
  verifyPasswordScrypt,
} from './src/server/auth.ts';
import {
  LocalPreviewBillingGateway,
  type BillingGateway,
} from './src/server/billing.ts';
import {
  bootstrapDemoUsersAndWorkspaces,
  createDatabaseClientFromEnv,
  type DatabaseClient,
  type DbUserRow,
} from './src/server/db.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const isProduction = process.env.NODE_ENV === 'production';

export const MAX_ABS_CENTS = 1_000_000_000;
export const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
export const DEFAULT_RATE_LIMIT_MAX_REQUESTS = 20;
export const DEFAULT_RATE_LIMIT_MAX_ENTRIES = 2000;
export const DEFAULT_GEMINI_TIMEOUT_MS = 12_000;

export interface FinancialContextPayload {
  periodLabel: string;
  referenceDate: string;
  remainingDays: number;
  isPeriodClosed: boolean;
  isDeficit: boolean;
  availableToSpendCents: number;
  dailyCeilingCents: number;
  plannedFreeCeilingCents: number;
  periodRevenuesCents: number;
  periodPendingRevenuesCents: number;
  periodFixedExpensesCents: number;
  periodVariableExpensesCents: number;
  currentCashBalanceCents: number;
  reserveBalanceCents: number;
  overduePriorExpensesCents?: number;
  periodInstallmentExpensesCents?: number;
  topCategories: Array<{ name: string; totalCents: number }>;
  availableCategories: Array<{ id: string; name: string; type: string }>;
}

export interface AssistantHistoryItem {
  sender: 'user' | 'ai';
  text: string;
}

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAfterSeconds: number;
}

/**
 * Contrato de armazenamento de rate limit preparado para evolução para Redis/store compartilhado.
 */
export interface RateLimitStore {
  readonly scope: 'in-memory-single-instance' | 'distributed';
  consume(clientKey: string, now?: number): Promise<RateLimitResult> | RateLimitResult;
}

export class InMemoryRateLimitStore implements RateLimitStore {
  readonly scope = 'in-memory-single-instance' as const;
  private readonly windowMs: number;
  private readonly maxRequests: number;
  private readonly maxEntries: number;
  private readonly entries = new Map<string, number[]>();

  constructor(options?: {
    windowMs?: number;
    maxRequests?: number;
    maxEntries?: number;
  }) {
    this.windowMs = Math.max(1000, options?.windowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS);
    this.maxRequests = Math.max(1, options?.maxRequests ?? DEFAULT_RATE_LIMIT_MAX_REQUESTS);
    this.maxEntries = Math.max(10, options?.maxEntries ?? DEFAULT_RATE_LIMIT_MAX_ENTRIES);
  }

  get size(): number {
    return this.entries.size;
  }

  private prune(now: number): void {
    const windowStart = now - this.windowMs;
    for (const [key, list] of this.entries.entries()) {
      const active = list.filter((ts) => ts > windowStart);
      if (active.length === 0) {
        this.entries.delete(key);
      } else if (active.length !== list.length) {
        this.entries.set(key, active);
      }
    }

    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (typeof oldestKey !== 'string') break;
      this.entries.delete(oldestKey);
    }
  }

  consume(clientKey: string, now: number = Date.now()): RateLimitResult {
    const normalizedKey = (clientKey || 'unknown-client').slice(0, 128);
    const windowStart = now - this.windowMs;

    const existing = this.entries.get(normalizedKey);
    const active = existing ? existing.filter((ts) => ts > windowStart) : [];

    if (active.length >= this.maxRequests) {
      this.entries.delete(normalizedKey);
      this.entries.set(normalizedKey, active);
      const oldestActive = active[0] ?? now;
      const resetAfterMs = Math.max(1000, oldestActive + this.windowMs - now);
      return {
        allowed: false,
        limit: this.maxRequests,
        remaining: 0,
        resetAfterSeconds: Math.ceil(resetAfterMs / 1000),
      };
    }

    if (!existing && this.entries.size >= this.maxEntries) {
      this.prune(now);
    } else if (this.entries.size > Math.floor(this.maxEntries * 0.75)) {
      this.prune(now);
    }

    active.push(now);
    this.entries.delete(normalizedKey);
    this.entries.set(normalizedKey, active);

    const oldestActive = active[0] ?? now;
    const resetAfterMs = Math.max(1000, oldestActive + this.windowMs - now);
    return {
      allowed: true,
      limit: this.maxRequests,
      remaining: Math.max(0, this.maxRequests - active.length),
      resetAfterSeconds: Math.ceil(resetAfterMs / 1000),
    };
  }
}

export interface AuthenticatedUser {
  id: string;
  email: string;
  role: 'user' | 'admin';
  authProvider: 'session-cookie' | 'jwt-bearer';
}

export type SessionVerifier = (
  req: express.Request
) => Promise<AuthenticatedUser | null> | AuthenticatedUser | null;

export interface GeminiClientLike {
  models: {
    generateContent(params: {
      model: string;
      contents: string;
      config?: Record<string, unknown>;
    }): Promise<{ text?: string }>;
  };
}

export interface CreateAppOptions {
  apiKeyOverride?: string | null;
  geminiClientFactory?: (apiKey: string) => GeminiClientLike;
  rateLimiter?: RateLimitStore;
  authenticateRequest?: SessionVerifier;
  enableVite?: boolean;
  trustProxy?: boolean;
  isProductionMode?: boolean;
  allowUnauthenticatedDemoInProduction?: boolean;
  requestTimeoutMs?: number;
  database?: DatabaseClient;
  sqlitePath?: string;
  billingGateway?: BillingGateway;
}

function toPublicAccount(user: DbUserRow): PublicAccountSummary {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    roleLabel: user.roleLabel,
    isDemo: user.isDemo,
  };
}

function getConfiguredGeminiKey(override?: string | null): string | null {
  if (override !== undefined) {
    const trimmed = override?.trim();
    return trimmed && trimmed !== 'MY_GEMINI_API_KEY' ? trimmed : null;
  }
  const raw = process.env.GEMINI_API_KEY?.trim();
  if (!raw || raw === 'MY_GEMINI_API_KEY') return null;
  return raw;
}

function formatBRL(cents: number): string {
  const safe = Number.isFinite(cents) ? Math.trunc(cents) : 0;
  return new Intl.NumberFormat('pt-BR', {
    style: 'currency',
    currency: 'BRL',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format((safe === 0 ? 0 : safe) / 100);
}

function truncateCentsPerDay(availableCents: number, remainingDays: number): number {
  if (!Number.isFinite(availableCents) || !Number.isFinite(remainingDays)) return 0;
  if (availableCents <= 0 || remainingDays <= 0) return 0;
  return Math.trunc(availableCents / remainingDays);
}

function stripControlChars(value: string): string {
  return value.replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim();
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function findUnexpectedKeys(
  obj: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>
): string[] {
  return Object.keys(obj).filter((k) => !allowedKeys.has(k));
}

function isValidCalendarISODate(dateStr: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

const BODY_ALLOWED_KEYS = new Set(['prompt', 'history', 'financialContext']);
const CONTEXT_ALLOWED_KEYS = new Set([
  'periodLabel',
  'referenceDate',
  'remainingDays',
  'isPeriodClosed',
  'isDeficit',
  'availableToSpendCents',
  'dailyCeilingCents',
  'plannedFreeCeilingCents',
  'periodRevenuesCents',
  'periodPendingRevenuesCents',
  'periodFixedExpensesCents',
  'periodVariableExpensesCents',
  'currentCashBalanceCents',
  'reserveBalanceCents',
  'overduePriorExpensesCents',
  'periodInstallmentExpensesCents',
  'topCategories',
  'availableCategories',
]);
const TOP_CATEGORY_ALLOWED_KEYS = new Set(['name', 'totalCents']);
const AVAILABLE_CATEGORY_ALLOWED_KEYS = new Set(['id', 'name', 'type']);
const HISTORY_ITEM_ALLOWED_KEYS = new Set(['sender', 'text']);

function validateBoundedInt(
  value: unknown,
  fieldName: string,
  min: number,
  max: number
): { ok: true; value: number } | { ok: false; error: string } {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    return { ok: false, error: `Campo "${fieldName}" deve ser um número inteiro finito.` };
  }
  if (value < min || value > max) {
    return { ok: false, error: `Campo "${fieldName}" fora dos limites permitidos.` };
  }
  return { ok: true, value };
}

function validateAndSanitizeFinancialContext(
  raw: unknown
): { ok: true; value: FinancialContextPayload } | { ok: false; error: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'Contexto financeiro deve ser um objeto JSON válido.' };
  }

  const unexpected = findUnexpectedKeys(raw, CONTEXT_ALLOWED_KEYS);
  if (unexpected.length > 0) {
    return {
      ok: false,
      error: `Campos não permitidos em financialContext: ${unexpected.slice(0, 5).join(', ')}.`,
    };
  }

  const rawRefDate = raw.referenceDate;
  let referenceDate = '';
  if (rawRefDate !== undefined) {
    if (typeof rawRefDate !== 'string') {
      return { ok: false, error: 'referenceDate inválido.' };
    }
    const trimmedDate = rawRefDate.trim();
    if (trimmedDate !== '') {
      if (!isValidCalendarISODate(trimmedDate)) {
        return { ok: false, error: 'referenceDate deve ser uma data válida no formato YYYY-MM-DD.' };
      }
      referenceDate = trimmedDate;
    }
  }

  if (raw.periodLabel !== undefined && typeof raw.periodLabel !== 'string') {
    return { ok: false, error: 'periodLabel deve ser uma string.' };
  }

  const remainingDaysRes = validateBoundedInt(raw.remainingDays ?? 0, 'remainingDays', 0, 366);
  if (!remainingDaysRes.ok) return remainingDaysRes;

  const availableRes = validateBoundedInt(
    raw.availableToSpendCents,
    'availableToSpendCents',
    -MAX_ABS_CENTS,
    MAX_ABS_CENTS
  );
  if (!availableRes.ok) return availableRes;

  const dailyRes = validateBoundedInt(raw.dailyCeilingCents, 'dailyCeilingCents', 0, MAX_ABS_CENTS);
  if (!dailyRes.ok) return dailyRes;

  const plannedRes = validateBoundedInt(
    raw.plannedFreeCeilingCents ?? 0,
    'plannedFreeCeilingCents',
    -MAX_ABS_CENTS,
    MAX_ABS_CENTS
  );
  if (!plannedRes.ok) return plannedRes;

  const revenuesRes = validateBoundedInt(
    raw.periodRevenuesCents ?? 0,
    'periodRevenuesCents',
    0,
    MAX_ABS_CENTS
  );
  if (!revenuesRes.ok) return revenuesRes;

  const pendingRevRes = validateBoundedInt(
    raw.periodPendingRevenuesCents ?? 0,
    'periodPendingRevenuesCents',
    0,
    MAX_ABS_CENTS
  );
  if (!pendingRevRes.ok) return pendingRevRes;

  const fixedRes = validateBoundedInt(
    raw.periodFixedExpensesCents ?? 0,
    'periodFixedExpensesCents',
    0,
    MAX_ABS_CENTS
  );
  if (!fixedRes.ok) return fixedRes;

  const variableRes = validateBoundedInt(
    raw.periodVariableExpensesCents ?? 0,
    'periodVariableExpensesCents',
    0,
    MAX_ABS_CENTS
  );
  if (!variableRes.ok) return variableRes;

  const cashRes = validateBoundedInt(
    raw.currentCashBalanceCents ?? 0,
    'currentCashBalanceCents',
    -MAX_ABS_CENTS,
    MAX_ABS_CENTS
  );
  if (!cashRes.ok) return cashRes;

  const reserveRes = validateBoundedInt(
    raw.reserveBalanceCents ?? 0,
    'reserveBalanceCents',
    0,
    MAX_ABS_CENTS
  );
  if (!reserveRes.ok) return reserveRes;

  const overdueRes = validateBoundedInt(
    raw.overduePriorExpensesCents ?? 0,
    'overduePriorExpensesCents',
    0,
    MAX_ABS_CENTS
  );
  if (!overdueRes.ok) return overdueRes;

  const installmentRes = validateBoundedInt(
    raw.periodInstallmentExpensesCents ?? 0,
    'periodInstallmentExpensesCents',
    0,
    MAX_ABS_CENTS
  );
  if (!installmentRes.ok) return installmentRes;

  if (
    (raw.isPeriodClosed !== undefined && typeof raw.isPeriodClosed !== 'boolean') ||
    (raw.isDeficit !== undefined && typeof raw.isDeficit !== 'boolean')
  ) {
    return { ok: false, error: 'Indicadores booleanos inválidos em financialContext.' };
  }

  const topCategories: Array<{ name: string; totalCents: number }> = [];
  if (raw.topCategories !== undefined) {
    if (!Array.isArray(raw.topCategories) || raw.topCategories.length > 12) {
      return { ok: false, error: 'topCategories deve ser uma lista com até 12 itens.' };
    }
    for (const item of raw.topCategories.slice(0, 6)) {
      if (!isPlainObject(item)) {
        return { ok: false, error: 'Item inválido em topCategories.' };
      }
      if (findUnexpectedKeys(item, TOP_CATEGORY_ALLOWED_KEYS).length > 0) {
        return { ok: false, error: 'Campos extras não permitidos em topCategories.' };
      }
      if (typeof item.name !== 'string' || !item.name.trim()) {
        return { ok: false, error: 'Nome de categoria inválido em topCategories.' };
      }
      const totRes = validateBoundedInt(item.totalCents, 'topCategories.totalCents', 0, MAX_ABS_CENTS);
      if (!totRes.ok) return totRes;
      topCategories.push({
        name: stripControlChars(item.name).slice(0, 40),
        totalCents: totRes.value,
      });
    }
  }

  const availableCategories: Array<{ id: string; name: string; type: string }> = [];
  if (raw.availableCategories !== undefined) {
    if (!Array.isArray(raw.availableCategories) || raw.availableCategories.length > 40) {
      return { ok: false, error: 'availableCategories deve ser uma lista com até 40 itens.' };
    }
    for (const item of raw.availableCategories.slice(0, 25)) {
      if (!isPlainObject(item)) {
        return { ok: false, error: 'Item inválido em availableCategories.' };
      }
      if (findUnexpectedKeys(item, AVAILABLE_CATEGORY_ALLOWED_KEYS).length > 0) {
        return { ok: false, error: 'Campos extras não permitidos em availableCategories.' };
      }
      if (
        typeof item.id !== 'string' ||
        !item.id.trim() ||
        typeof item.name !== 'string' ||
        !item.name.trim() ||
        typeof item.type !== 'string' ||
        !['receita', 'despesa', 'ambos'].includes(item.type)
      ) {
        return { ok: false, error: 'Categoria inválida em availableCategories.' };
      }
      availableCategories.push({
        id: stripControlChars(item.id).slice(0, 40),
        name: stripControlChars(item.name).slice(0, 40),
        type: item.type,
      });
    }
  }

  return {
    ok: true,
    value: {
      periodLabel:
        typeof raw.periodLabel === 'string' && raw.periodLabel.trim()
          ? stripControlChars(raw.periodLabel).slice(0, 60)
          : 'Ciclo atual',
      referenceDate,
      remainingDays: remainingDaysRes.value,
      isPeriodClosed: Boolean(raw.isPeriodClosed),
      isDeficit: Boolean(raw.isDeficit),
      availableToSpendCents: availableRes.value,
      dailyCeilingCents: dailyRes.value,
      plannedFreeCeilingCents: plannedRes.value,
      periodRevenuesCents: revenuesRes.value,
      periodPendingRevenuesCents: pendingRevRes.value,
      periodFixedExpensesCents: fixedRes.value,
      periodVariableExpensesCents: variableRes.value,
      currentCashBalanceCents: cashRes.value,
      reserveBalanceCents: reserveRes.value,
      overduePriorExpensesCents: overdueRes.value,
      periodInstallmentExpensesCents: installmentRes.value,
      topCategories,
      availableCategories,
    },
  };
}

function buildServerVerifiedContextFromWorkspace(
  workspace: WorkspaceState,
  requestedReferenceDate?: string
): {
  context: FinancialContextPayload;
  risksSummary: Array<{ severity: string; title: string }>;
  upcomingSummary: Array<{ description: string; date: string; amount: string }>;
  goalsSummary: Array<{ title: string; progressPct: number }>;
} {
  const referenceDate =
    requestedReferenceDate && isValidCalendarISODate(requestedReferenceDate)
      ? requestedReferenceDate
      : getTodayISO();

  const { start, end, label } = getPeriodRangeForReference(
    referenceDate,
    0,
    workspace.settings.cycleClosingDay
  );
  const ceiling = calculateDailyCeiling(workspace, start, end, referenceDate);
  const periodTxs = expandTransactionsThroughDate(workspace, end, start).filter(
    (tx) => tx.date >= start && tx.date <= end
  );
  const reserveBalanceCents = calculateReserveBalanceCents(workspace.reserveMovements);
  const topCategories = calculateCategoryBreakdown(periodTxs, workspace.categories, 'despesa')
    .slice(0, 6)
    .map((c) => ({ name: c.categoryName, totalCents: c.totalCents }));

  const risks = analyzeFinancialRisks(workspace, ceiling, periodTxs).map((r) => ({
    severity: r.severity,
    title: r.title,
  }));
  const upcoming = getUpcomingCommitments(
    workspace,
    referenceDate,
    addMonthsISO(end, 1),
    5
  ).map((u) => ({
    description: u.description,
    date: u.date,
    amount: formatBRL(u.amountCents),
  }));
  const goalsSummary = workspace.goals
    .filter((g) => !g.isArchived)
    .slice(0, 5)
    .map((g) => ({
      title: g.title,
      progressPct: g.targetCents > 0 ? Math.min(100, Math.round((g.savedCents / g.targetCents) * 100)) : 0,
    }));

  return {
    context: {
      periodLabel: label,
      referenceDate,
      remainingDays: ceiling.remainingDays,
      isPeriodClosed: ceiling.isPeriodClosed,
      isDeficit: ceiling.isDeficit,
      availableToSpendCents: ceiling.availableToSpendCents,
      dailyCeilingCents: ceiling.dailyCeilingCents,
      plannedFreeCeilingCents: ceiling.plannedFreeCeilingCents,
      periodRevenuesCents: ceiling.periodRevenuesCents,
      periodPendingRevenuesCents: ceiling.periodPendingRevenuesCents,
      periodFixedExpensesCents: ceiling.periodFixedExpensesCents,
      periodVariableExpensesCents: ceiling.periodVariableExpensesCents,
      currentCashBalanceCents: ceiling.currentCashBalanceCents,
      reserveBalanceCents,
      overduePriorExpensesCents: ceiling.overduePriorExpensesCents,
      periodInstallmentExpensesCents: ceiling.periodInstallmentExpensesCents,
      topCategories,
      availableCategories: workspace.categories.map((c) => ({
        id: c.id,
        name: c.name,
        type: c.type,
      })),
    },
    risksSummary: risks,
    upcomingSummary: upcoming,
    goalsSummary,
  };
}

function validateAndSanitizeHistory(
  rawHistory: unknown
): { ok: true; value: AssistantHistoryItem[] } | { ok: false; error: string } {
  if (rawHistory === undefined) {
    return { ok: true, value: [] };
  }
  if (!Array.isArray(rawHistory)) {
    return { ok: false, error: 'O histórico deve ser um array.' };
  }
  if (rawHistory.length > 20) {
    return { ok: false, error: 'O histórico não pode exceder 20 mensagens.' };
  }

  const sanitized: AssistantHistoryItem[] = [];
  for (const item of rawHistory.slice(-6)) {
    if (!isPlainObject(item)) {
      return { ok: false, error: 'Item de histórico inválido.' };
    }
    if (findUnexpectedKeys(item, HISTORY_ITEM_ALLOWED_KEYS).length > 0) {
      return { ok: false, error: 'Campos não permitidos em item do histórico.' };
    }
    if (item.sender !== 'user' && item.sender !== 'ai') {
      return { ok: false, error: 'Remetente inválido no histórico.' };
    }
    if (typeof item.text !== 'string') {
      return { ok: false, error: 'Texto inválido no histórico.' };
    }
    sanitized.push({
      sender: item.sender,
      text: stripControlChars(item.text).slice(0, 400),
    });
  }

  return { ok: true, value: sanitized };
}

function normalizeValidIp(rawIp: string | undefined): string | null {
  if (!rawIp || typeof rawIp !== 'string') return null;
  const trimmed = rawIp.trim();
  if (!trimmed) return null;
  if (isIP(trimmed) !== 0) return trimmed;
  if (trimmed.startsWith('::ffff:')) {
    const ipv4 = trimmed.slice(7);
    if (isIP(ipv4) === 4) return ipv4;
  }
  return null;
}

function extractClientKey(req: express.Request, trustProxy: boolean): string {
  if (trustProxy) {
    const forwarded = normalizeValidIp(req.ip);
    if (forwarded) return forwarded;
  }
  const socketIp = normalizeValidIp(req.socket?.remoteAddress);
  if (socketIp) return socketIp;
  if (!trustProxy) {
    const fallbackReqIp = normalizeValidIp(req.ip);
    if (fallbackReqIp) return fallbackReqIp;
  }
  return 'unknown-client';
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return promise;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Gemini request timeout after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function buildDivergentSimulationClarification(
  interpretation: PromptInterpretation,
  rejectionReason: string | undefined,
  ctx: FinancialContextPayload
): string {
  const ceilingInfo = `Pelo contexto da conta, seu teto livre atual é ${formatBRL(
    ctx.availableToSpendCents
  )} (${formatBRL(ctx.dailyCeilingCents)}/dia para ${ctx.remainingDays} dias).`;

  if (interpretation.kind === 'ambiguous_comparison') {
    const listed = interpretation.candidateAmountsCents.map(formatBRL).join(' e ');
    return `Identifiquei uma comparação entre valores (${listed}) e não escolhi nenhum automaticamente. Informe qual único valor deseja simular para calcular o impacto no seu teto. ${ceilingInfo}`;
  }

  if (interpretation.kind === 'ambiguous_multiple') {
    const listed = interpretation.candidateAmountsCents.map(formatBRL).join(' e ');
    return `Detectei múltiplos valores ou operações mistas${
      listed ? ` (${listed})` : ''
    }. Para evitar simulações imprecisas, informe apenas uma operação e um valor por vez. ${ceilingInfo}`;
  }

  if (interpretation.kind === 'missing_amount' || interpretation.kind === 'saldo_only') {
    return `Não apliquei simulação porque nenhum valor específico de compra ou aporte foi informado sem ambiguidade. Informe um único valor em R$ para simular. ${ceilingInfo}`;
  }

  if (interpretation.kind === 'informative') {
    return `${ceilingInfo} Caso deseje simular uma compra ou aporte específico, informe o valor único em R$ sem alterar seus lançamentos.`;
  }

  const expectedFormatted =
    interpretation.expectedAmountCents !== null
      ? formatBRL(interpretation.expectedAmountCents)
      : 'valor informado';

  return `Rejeitei a simulação retornada pelo modelo porque ela divergiu dos parâmetros da sua pergunta (${
    rejectionReason ?? `esperado ${expectedFormatted}`
  }). Confirme ou reformule informando claramente um único valor e se trata-se de compra ou aporte. ${ceilingInfo}`;
}

export async function createApp(options: CreateAppOptions = {}): Promise<express.Express> {
  const app = express();
  const trustProxy = options.trustProxy ?? process.env.TRUST_PROXY === 'true';
  if (trustProxy) {
    app.set('trust proxy', 1);
  }

  const db = createDatabaseClientFromEnv({
    database: options.database,
    sqlitePath: options.sqlitePath,
  });
  await db.init();
  await bootstrapDemoUsersAndWorkspaces(db);
  app.locals.db = db;

  const billingGateway = options.billingGateway ?? new LocalPreviewBillingGateway();
  const rateLimiter = options.rateLimiter ?? new InMemoryRateLimitStore();
  const runningInProduction = options.isProductionMode ?? isProduction;
  const allowDemoInProduction =
    options.allowUnauthenticatedDemoInProduction ??
    process.env.ALLOW_UNAUTHENTICATED_AI_DEMO === 'true';

  // Cabeçalhos básicos de segurança compatíveis com iframe do AI Studio (sem X-Frame-Options)
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  // Webhook de pagamento precisa de raw body antes dos parsers JSON
  app.post(
    '/api/billing/webhook',
    express.raw({ type: '*/*', limit: '64kb' }),
    async (req, res) => {
      const rawBody = Buffer.isBuffer(req.body)
        ? req.body.toString('utf8')
        : typeof req.body === 'string'
        ? req.body
        : '';
      const sig =
        (typeof req.headers['x-teto-signature'] === 'string' && req.headers['x-teto-signature']) ||
        (typeof req.headers['x-webhook-signature'] === 'string' && req.headers['x-webhook-signature']) ||
        undefined;

      const outcome = await billingGateway.processWebhook(db, rawBody, sig);
      if (!outcome.ok) {
        res.status(outcome.statusCode).json({ error: outcome.error });
        return;
      }
      res.json({ ok: true, userId: outcome.updatedUserId, billing: outcome.status });
    }
  );

  // Limite estrito de 32kb para rotas de IA (preservando contrato dos testes existentes)
  const aiJsonParser = express.json({ limit: '32kb' });
  const appJsonParser = express.json({ limit: '512kb' });

  app.use('/api/ai', aiJsonParser, (
    err: unknown,
    _req: express.Request,
    res: express.Response,
    next: express.NextFunction
  ) => {
    if (
      err &&
      typeof err === 'object' &&
      'type' in err &&
      (err as { type?: unknown }).type === 'entity.too.large'
    ) {
      res.status(413).json({ error: 'Payload excede o limite máximo de 32kb.' });
      return;
    }
    if (err instanceof SyntaxError && 'body' in err) {
      res.status(400).json({ error: 'Corpo da requisição JSON inválido.' });
      return;
    }
    next(err);
  });

  app.use(['/api/auth', '/api/workspace', '/api/billing'], appJsonParser, (
    err: unknown,
    _req: express.Request,
    res: express.Response,
    next: express.NextFunction
  ) => {
    if (
      err &&
      typeof err === 'object' &&
      'type' in err &&
      (err as { type?: unknown }).type === 'entity.too.large'
    ) {
      res.status(413).json({ error: 'Payload excede o limite máximo de 512kb.' });
      return;
    }
    if (err instanceof SyntaxError && 'body' in err) {
      res.status(400).json({ error: 'Corpo da requisição JSON inválido.' });
      return;
    }
    next(err);
  });

  // ============================================================================
  // 0. HEALTH CHECK
  // ============================================================================
  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      dbDialect: db.dialect,
      timestamp: new Date().toISOString(),
    });
  });

  // ============================================================================
  // 1. AUTENTICAÇÃO E SESSÕES PERSISTIDAS NO BANCO SQL
  // ============================================================================
  app.get('/api/auth/accounts', async (_req, res) => {
    const allUsers = await db.listPublicUsers();
    res.json({
      accounts: allUsers.filter((u) => u.isDemo),
      dbDialect: db.dialect,
    });
  });

  app.post('/api/auth/register', async (req, res) => {
    if (!isPlainObject(req.body)) {
      res.status(400).json({ error: 'Corpo JSON inválido.' });
      return;
    }
    const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    const rememberMe = req.body.rememberMe !== false;

    if (name.length < 2 || name.length > 80) {
      res.status(400).json({ error: 'Informe seu nome completo (mínimo 2 caracteres).' });
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      res.status(400).json({ error: 'Informe um e-mail válido.' });
      return;
    }
    const strength = validatePasswordStrength(password);
    if (!strength.ok) {
      res.status(400).json({ error: strength.error });
      return;
    }

    const existing = await db.findUserByEmail(email);
    if (existing) {
      res.status(409).json({ error: 'Já existe uma conta cadastrada com este e-mail.' });
      return;
    }

    const { salt, hash } = await hashPasswordScrypt(password);
    const userId = `usr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const initialWorkspace = createEmptyWorkspace({
      name,
      email,
      roleLabel: 'Orçamento Pessoal',
    });

    const user = await db.createUser({
      id: userId,
      name,
      email,
      roleLabel: 'Orçamento Pessoal',
      passwordHash: hash,
      passwordSalt: salt,
      isDemo: false,
      initialWorkspace,
    });

    const session = await issueSession(db, user.id, rememberMe);
    await db.recordAuditEvent({ userId: user.id, eventType: 'auth.registered' });

    const billing = await billingGateway.getStatus(db, user);
    res.setHeader('Set-Cookie', buildSessionCookieHeader(req, session.rawToken, session.maxAgeSeconds));
    res.status(201).json({
      user: toPublicAccount(user),
      workspace: initialWorkspace,
      billing,
      sessionToken: session.rawToken,
      dbDialect: db.dialect,
    });
  });

  app.post('/api/auth/login', async (req, res) => {
    if (!isPlainObject(req.body)) {
      res.status(400).json({ error: 'Corpo JSON inválido.' });
      return;
    }
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    const rememberMe = req.body.rememberMe !== false;

    if (!email || !password) {
      res.status(400).json({ error: 'Informe seu e-mail e senha de acesso.' });
      return;
    }

    const user = await db.findUserByEmail(email);
    if (!user) {
      res.status(401).json({ error: 'E-mail ou senha inválidos.' });
      return;
    }

    const validPassword = await verifyPasswordScrypt(password, user.passwordSalt, user.passwordHash);
    if (!validPassword) {
      res.status(401).json({ error: 'E-mail ou senha inválidos.' });
      return;
    }

    const session = await issueSession(db, user.id, rememberMe);
    let ws = await db.getWorkspaceByUserId(user.id);
    if (!ws) {
      ws = await db.upsertWorkspace(
        user.id,
        createEmptyWorkspace({ name: user.name, email: user.email, roleLabel: user.roleLabel })
      );
    }
    const billing = await billingGateway.getStatus(db, user);
    await db.recordAuditEvent({ userId: user.id, eventType: 'auth.login' });

    res.setHeader('Set-Cookie', buildSessionCookieHeader(req, session.rawToken, session.maxAgeSeconds));
    res.json({
      user: toPublicAccount(user),
      workspace: ws.state,
      billing,
      sessionToken: session.rawToken,
      dbDialect: db.dialect,
    });
  });

  app.post('/api/auth/demo', async (req, res) => {
    const accountId =
      isPlainObject(req.body) && typeof req.body.accountId === 'string' && req.body.accountId.trim()
        ? req.body.accountId.trim()
        : 'demo-lucas';
    const rememberMe = isPlainObject(req.body) ? req.body.rememberMe !== false : true;

    const user = await db.findUserById(accountId);
    if (!user || !user.isDemo) {
      res.status(403).json({
        error: 'Acesso rápido com 1 clique está disponível apenas para perfis de demonstração.',
      });
      return;
    }

    const session = await issueSession(db, user.id, rememberMe);
    const ws = await db.getWorkspaceByUserId(user.id);
    const billing = await billingGateway.getStatus(db, user);
    await db.recordAuditEvent({ userId: user.id, eventType: 'auth.demo_login' });

    res.setHeader('Set-Cookie', buildSessionCookieHeader(req, session.rawToken, session.maxAgeSeconds));
    res.json({
      user: toPublicAccount(user),
      workspace: ws?.state ?? createEmptyWorkspace({ name: user.name, email: user.email }),
      billing,
      sessionToken: session.rawToken,
      dbDialect: db.dialect,
    });
  });

  app.post('/api/auth/logout', async (req, res) => {
    const extracted = extractBearerOrCookieToken(req);
    if (extracted?.authSource === 'cookie' && !isCookieMutationCsrfSafe(req)) {
      res.status(403).json({ error: 'Cabeçalho de proteção CSRF ausente.' });
      return;
    }
    if (extracted) {
      await db.deleteSessionByHash(hashOpaqueToken(extracted.token));
    }
    res.setHeader('Set-Cookie', buildClearSessionCookieHeader(req));
    res.json({ ok: true });
  });

  app.get('/api/auth/me', async (req, res) => {
    const auth = await authenticateDbSession(db, req);
    if (!auth) {
      res.status(401).json({ error: 'Sessão não autenticada.' });
      return;
    }
    const ws = await db.getWorkspaceByUserId(auth.user.id);
    const billing = await billingGateway.getStatus(db, auth.user);
    res.json({
      user: toPublicAccount(auth.user),
      workspace:
        ws?.state ??
        createEmptyWorkspace({
          name: auth.user.name,
          email: auth.user.email,
          roleLabel: auth.user.roleLabel,
        }),
      billing,
      dbDialect: db.dialect,
    });
  });

  app.post('/api/auth/forgot-password', async (req, res) => {
    if (!isPlainObject(req.body) || typeof req.body.email !== 'string') {
      res.status(400).json({ error: 'Informe um e-mail válido para recuperação.' });
      return;
    }
    const email = req.body.email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      res.status(400).json({ error: 'Informe um e-mail válido.' });
      return;
    }

    const outcome = await requestPasswordReset(db, email, {
      isProductionMode: runningInProduction,
    });
    res.json(outcome);
  });

  app.post('/api/auth/reset-password', async (req, res) => {
    if (!isPlainObject(req.body)) {
      res.status(400).json({ error: 'Corpo JSON inválido.' });
      return;
    }
    const token = typeof req.body.token === 'string' ? req.body.token : '';
    const newPassword = typeof req.body.newPassword === 'string' ? req.body.newPassword : '';
    const result = await executePasswordReset(db, token, newPassword);
    if (!result.ok) {
      res.status(400).json({ error: result.error });
      return;
    }
    res.json({ ok: true, message: 'Senha redefinida com sucesso. Faça login com sua nova senha.' });
  });

  // ============================================================================
  // 2. WORKSPACE FINANCEIRO E MIGRAÇÃO DE DADOS LOCAIS
  // ============================================================================
  app.get('/api/workspace', async (req, res) => {
    const auth = await authenticateDbSession(db, req);
    if (!auth) {
      res.status(401).json({ error: 'Sessão não autenticada.' });
      return;
    }
    const ws = await db.getWorkspaceByUserId(auth.user.id);
    const billing = await billingGateway.getStatus(db, auth.user);
    if (!ws) {
      const fresh = createEmptyWorkspace({
        name: auth.user.name,
        email: auth.user.email,
        roleLabel: auth.user.roleLabel,
      });
      const created = await db.upsertWorkspace(auth.user.id, fresh);
      res.json({ workspace: created.state, updatedAt: created.updatedAt, billing });
      return;
    }
    res.json({ workspace: ws.state, updatedAt: ws.updatedAt, billing });
  });

  app.put('/api/workspace', async (req, res) => {
    const auth = await authenticateDbSession(db, req);
    if (!auth) {
      res.status(401).json({ error: 'Sessão não autenticada.' });
      return;
    }
    if (auth.authSource === 'cookie' && !isCookieMutationCsrfSafe(req)) {
      res.status(403).json({ error: 'Proteção CSRF bloqueou esta alteração.' });
      return;
    }
    if (!isPlainObject(req.body)) {
      res.status(400).json({ error: 'Corpo JSON inválido.' });
      return;
    }

    const rawWorkspace = 'workspace' in req.body ? req.body.workspace : req.body;
    const inspected = inspectAndRecoverWorkspace(rawWorkspace, undefined, {
      emailOverride: auth.user.email,
    });
    if (!inspected.ok) {
      res.status(400).json({ error: inspected.error });
      return;
    }

    // Impede elevação arbitrária do plano via PUT /api/workspace: plano segue estado do gateway
    const billingRow = await db.getBillingSubscription(auth.user.id);
    const authoritativePlan =
      billingRow?.plan ?? inspected.workspace.profile.plan;

    const sanitizedWorkspace: WorkspaceState = {
      ...inspected.workspace,
      profile: {
        ...inspected.workspace.profile,
        email: auth.user.email,
        plan: authoritativePlan,
      },
    };

    const saved = await db.upsertWorkspace(auth.user.id, sanitizedWorkspace);
    res.json({
      ok: true,
      workspace: saved.state,
      updatedAt: saved.updatedAt,
      recoveryReport: inspected.report,
    });
  });

  app.post('/api/workspace/migrate-local/preview', async (req, res) => {
    const auth = await authenticateDbSession(db, req);
    if (!auth) {
      res.status(401).json({ error: 'Sessão não autenticada.' });
      return;
    }
    if (auth.authSource === 'cookie' && !isCookieMutationCsrfSafe(req)) {
      res.status(403).json({ error: 'Proteção CSRF bloqueou esta solicitação.' });
      return;
    }
    if (!isPlainObject(req.body) || !Array.isArray(req.body.items)) {
      res.status(400).json({ error: 'Envie { items: [...] } para prévia de migração.' });
      return;
    }

    const serverWs = await db.getWorkspaceByUserId(auth.user.id);
    const serverHasData = Boolean(
      serverWs &&
        (serverWs.state.transactions.length > 0 ||
          serverWs.state.reserveMovements.length > 0 ||
          serverWs.state.goals.length > 0)
    );

    const previews = req.body.items.slice(0, 10).map((item, idx) => {
      if (!isPlainObject(item)) {
        return { index: idx, valid: false, error: 'Item malformado.' };
      }
      const inspected = inspectAndRecoverWorkspace(item.workspace, undefined, {
        emailOverride: auth.user.email,
      });
      if (!inspected.ok) {
        return {
          index: idx,
          sourceKey: typeof item.sourceKey === 'string' ? item.sourceKey : `local_${idx}`,
          valid: false,
          error: inspected.error,
        };
      }
      const ws = inspected.workspace;
      return {
        index: idx,
        sourceKey: typeof item.sourceKey === 'string' ? item.sourceKey : `local_${idx}`,
        accountName:
          typeof item.accountName === 'string' && item.accountName.trim()
            ? item.accountName.trim()
            : ws.profile.name,
        accountEmail:
          typeof item.accountEmail === 'string' && item.accountEmail.trim()
            ? item.accountEmail.trim()
            : ws.profile.email,
        valid: true,
        isDemoData: ws.isDemoData,
        transactionsCount: ws.transactions.length,
        recurringRulesCount: ws.recurringRules.length,
        reserveMovementsCount: ws.reserveMovements.length,
        goalsCount: ws.goals.length,
        hadPartialRecovery: inspected.report.hadPartialRecovery,
      };
    });

    res.json({
      serverHasData,
      previews,
    });
  });

  app.post('/api/workspace/migrate-local/import', async (req, res) => {
    const auth = await authenticateDbSession(db, req);
    if (!auth) {
      res.status(401).json({ error: 'Sessão não autenticada.' });
      return;
    }
    if (auth.authSource === 'cookie' && !isCookieMutationCsrfSafe(req)) {
      res.status(403).json({ error: 'Proteção CSRF bloqueou esta migração.' });
      return;
    }
    if (!isPlainObject(req.body)) {
      res.status(400).json({ error: 'Corpo JSON inválido.' });
      return;
    }

    const mode = req.body.mode === 'overwrite_with_local' ? 'overwrite_with_local' : 'replace_if_empty';
    const currentWs = await db.getWorkspaceByUserId(auth.user.id);
    const serverHasData = Boolean(
      currentWs &&
        (currentWs.state.transactions.length > 0 ||
          currentWs.state.reserveMovements.length > 0 ||
          currentWs.state.goals.length > 0)
    );

    if (mode === 'replace_if_empty' && serverHasData) {
      res.status(409).json({
        error:
          'Sua conta no servidor já possui dados gravados. Confirme explicitamente a substituição ou exporte um backup antes de importar.',
        requiresOverwriteConfirmation: true,
      });
      return;
    }

    const inspected = inspectAndRecoverWorkspace(req.body.workspace, undefined, {
      emailOverride: auth.user.email,
    });
    if (!inspected.ok) {
      res.status(400).json({ error: inspected.error });
      return;
    }

    const billingRow = await db.getBillingSubscription(auth.user.id);
    const nextWs: WorkspaceState = {
      ...inspected.workspace,
      isDemoData: auth.user.isDemo ? inspected.workspace.isDemoData : false,
      profile: {
        ...inspected.workspace.profile,
        email: auth.user.email,
        plan: billingRow?.plan ?? inspected.workspace.profile.plan,
      },
    };

    const saved = await db.upsertWorkspace(auth.user.id, nextWs);
    await db.recordAuditEvent({
      userId: auth.user.id,
      eventType: 'workspace.migrated_from_local',
      metadata: {
        mode,
        transactionsCount: nextWs.transactions.length,
        goalsCount: nextWs.goals.length,
      },
    });

    res.json({
      ok: true,
      workspace: saved.state,
      updatedAt: saved.updatedAt,
      report: inspected.report,
    });
  });

  // ============================================================================
  // 3. FREEMIUM & BILLING HONESTO
  // ============================================================================
  app.get('/api/billing/status', async (req, res) => {
    const auth = await authenticateDbSession(db, req);
    if (!auth) {
      res.status(401).json({ error: 'Sessão não autenticada.' });
      return;
    }
    const status = await billingGateway.getStatus(db, auth.user);
    res.json(status);
  });

  app.post('/api/billing/checkout-session', async (req, res) => {
    const auth = await authenticateDbSession(db, req);
    if (!auth) {
      res.status(401).json({ error: 'Sessão não autenticada.' });
      return;
    }
    if (auth.authSource === 'cookie' && !isCookieMutationCsrfSafe(req)) {
      res.status(403).json({ error: 'Proteção CSRF bloqueou esta alteração.' });
      return;
    }
    if (!isPlainObject(req.body)) {
      res.status(400).json({ error: 'Corpo JSON inválido.' });
      return;
    }
    const plan = req.body.plan === 'premium' ? 'premium' : req.body.plan === 'free' ? 'free' : null;
    if (!plan) {
      res.status(400).json({ error: 'Plano inválido. Use "free" ou "premium".' });
      return;
    }
    const paymentMethod =
      req.body.paymentMethod === 'cartao'
        ? 'cartao'
        : req.body.paymentMethod === 'pix'
        ? 'pix'
        : undefined;

    const outcome = await billingGateway.requestCheckoutOrSwitch(db, auth.user, {
      plan,
      paymentMethod,
    });
    const ws = await db.getWorkspaceByUserId(auth.user.id);
    res.json({
      ok: true,
      billing: outcome.billing,
      workspace: ws?.state ?? null,
    });
  });

  // ============================================================================
  // 4. TETO IA (GEMINI NO SERVIDOR + CONTEXTO VERIFICADO QUANDO AUTENTICADO)
  // ============================================================================
  app.get('/api/ai/status', async (req, res) => {
    const geminiConfigured = Boolean(getConfiguredGeminiKey(options.apiKeyOverride));
    const dbSession = options.authenticateRequest
      ? null
      : await authenticateDbSession(db, req);
    const hasCustomAuthHook = Boolean(options.authenticateRequest);
    const sessionVerified = Boolean(dbSession || hasCustomAuthHook);

    const productionBlockedWithoutAuth =
      runningInProduction && !sessionVerified && !allowDemoInProduction;

    res.json({
      geminiConfigured,
      mode:
        geminiConfigured && !productionBlockedWithoutAuth
          ? 'gemini'
          : 'local-simulator',
      authMode: sessionVerified ? 'session-verified' : 'local-mvp-unauthenticated',
      contextTrust: dbSession ? 'server-verified' : 'client-reported-unverified',
      rateLimitScope: rateLimiter.scope,
      productionAuthEnforced: runningInProduction && !allowDemoInProduction,
      demoModeAllowed: !runningInProduction || allowDemoInProduction,
    });
  });

  app.post('/api/ai/assistant', async (req, res) => {
    let dbAuth: Awaited<ReturnType<typeof authenticateDbSession>> = null;

    if (options.authenticateRequest) {
      try {
        const authUser = await options.authenticateRequest(req);
        if (!authUser) {
          res.status(401).json({ error: 'Sessão não autenticada para acessar o assistente.' });
          return;
        }
      } catch {
        res.status(401).json({ error: 'Falha ao verificar autenticação da sessão.' });
        return;
      }
    } else {
      dbAuth = await authenticateDbSession(db, req);
      if (dbAuth?.authSource === 'cookie' && !isCookieMutationCsrfSafe(req)) {
        res.status(403).json({ error: 'Proteção CSRF bloqueou esta requisição.' });
        return;
      }
      if (runningInProduction && !dbAuth && !allowDemoInProduction) {
        res.status(403).json({
          error:
            'Acesso direto à API Gemini sem autenticação no backend está bloqueado em produção. Configure autenticação de sessão ou defina ALLOW_UNAUTHENTICATED_AI_DEMO=true para demonstração controlada.',
          authRequiredInProduction: true,
          geminiConfigured: false,
        });
        return;
      }
    }

    const clientKey = dbAuth
      ? `user:${dbAuth.user.id}`
      : extractClientKey(req, trustProxy);
    const rateStatus = await rateLimiter.consume(clientKey);
    res.setHeader('X-RateLimit-Limit', String(rateStatus.limit));
    res.setHeader('X-RateLimit-Remaining', String(rateStatus.remaining));

    if (!rateStatus.allowed) {
      res.setHeader('Retry-After', String(rateStatus.resetAfterSeconds));
      res.status(429).json({
        error:
          'Muitas solicitações para o assistente em pouco tempo. Aguarde alguns segundos e tente novamente.',
        retryable: true,
      });
      return;
    }

    const apiKey = getConfiguredGeminiKey(options.apiKeyOverride);
    if (!apiKey) {
      res.status(503).json({
        error:
          'Integração Gemini não configurada neste servidor (GEMINI_API_KEY ausente). Use o modo Simulador Local.',
        geminiConfigured: false,
      });
      return;
    }

    if (!isPlainObject(req.body)) {
      res.status(400).json({ error: 'Corpo da requisição deve ser um objeto JSON.' });
      return;
    }

    const unexpectedBodyKeys = findUnexpectedKeys(req.body, BODY_ALLOWED_KEYS);
    if (unexpectedBodyKeys.length > 0) {
      res.status(400).json({
        error: `Campos não permitidos no corpo da requisição: ${unexpectedBodyKeys
          .slice(0, 5)
          .join(', ')}.`,
      });
      return;
    }

    const prompt = typeof req.body.prompt === 'string' ? stripControlChars(req.body.prompt) : '';
    if (!prompt || prompt.length > 600) {
      res.status(400).json({ error: 'Informe uma pergunta válida (até 600 caracteres).' });
      return;
    }

    const historyResult = validateAndSanitizeHistory(req.body.history);
    if (!historyResult.ok) {
      res.status(400).json({ error: historyResult.error });
      return;
    }
    const history = historyResult.value;

    let ctx: FinancialContextPayload;
    let contextTrust: 'server-verified' | 'client-reported-unverified' = 'client-reported-unverified';
    let extraServerInsights: {
      risksSummary: Array<{ severity: string; title: string }>;
      upcomingSummary: Array<{ description: string; date: string; amount: string }>;
      goalsSummary: Array<{ title: string; progressPct: number }>;
    } | null = null;

    if (dbAuth) {
      const dbWorkspace = await db.getWorkspaceByUserId(dbAuth.user.id);
      if (dbWorkspace) {
        const reqRefDate =
          isPlainObject(req.body.financialContext) &&
          typeof req.body.financialContext.referenceDate === 'string'
            ? req.body.financialContext.referenceDate.trim()
            : undefined;
        const verified = buildServerVerifiedContextFromWorkspace(dbWorkspace.state, reqRefDate);
        ctx = verified.context;
        extraServerInsights = {
          risksSummary: verified.risksSummary,
          upcomingSummary: verified.upcomingSummary,
          goalsSummary: verified.goalsSummary,
        };
        contextTrust = 'server-verified';
      } else {
        const ctxResult = validateAndSanitizeFinancialContext(req.body.financialContext);
        if (!ctxResult.ok) {
          res.status(400).json({ error: ctxResult.error });
          return;
        }
        ctx = ctxResult.value;
      }
    } else {
      const ctxResult = validateAndSanitizeFinancialContext(req.body.financialContext);
      if (!ctxResult.ok) {
        res.status(400).json({ error: ctxResult.error });
        return;
      }
      ctx = ctxResult.value;
    }

    const interpretation = interpretAssistantPrompt(prompt);

    const trustNote =
      contextTrust === 'server-verified'
        ? 'contexto verificado no banco de dados desta conta no servidor (sem integração bancária Open Finance externa)'
        : 'contexto financeiro informado pelo cliente (não verificado pelo servidor nem confirmado com instituição bancária)';

    const systemInstruction = [
      'Você é o Assistente Financeiro do aplicativo Teto Finance, respondendo em português brasileiro.',
      'Regras estritas:',
      `1. Utilize EXCLUSIVAMENTE os números fornecidos no ${trustNote}. NUNCA invente valores, transações, preços de compras ou saldos.`,
      '2. Se o usuário perguntar se pode comprar algo ou quanto deve guardar SEM informar o valor monetário explícito, NÃO presuma nem estime valores: peça para informar o valor desejado e mantenha simulationAmountCents = 0 e simulationKind = "nenhum".',
      '3. Se houver múltiplos valores, comparações ("ou") ou operações mistas na mesma pergunta, NÃO escolha um arbitrariamente: peça esclarecimento e mantenha simulationAmountCents = 0 e simulationKind = "nenhum".',
      '4. Realize simulações apenas em caráter hipotético; você NÃO cria, confirma ou registra lançamentos na conta.',
      '5. Quando o usuário informar explicitamente um único valor de gasto, preencha simulationAmountCents com esse valor exato em centavos inteiros (positivo) e simulationKind = "despesa" com suggestedDescription e suggestedCategoryId.',
      '6. Quando o usuário informar explicitamente um único valor para guardar/aportar na reserva, preencha simulationAmountCents com esse valor exato em centavos e simulationKind = "reserva".',
      '7. Se a pergunta for apenas informativa (ou mencionar apenas saldo existente sem gasto/aporte), deixe simulationAmountCents = 0 e simulationKind = "nenhum".',
      '8. Se o contexto informado for insuficiente para responder com segurança, informe claramente essa limitação. Seja claro, objetivo (máximo 3 frases curtas) e mencione valores formatados em R$.',
      '9. Caráter estritamente educativo: não forneça recomendação de investimentos regulamentados nem indique ativos financeiros específicos; foque apenas em orçamento, teto diário, metas e reserva.',
    ].join('\n');

    const contextSummary = {
      origemContexto: contextTrust,
      ciclo: ctx.periodLabel,
      dataReferencia: ctx.referenceDate,
      diasRestantesNoCiclo: ctx.remainingDays,
      cicloEncerrado: ctx.isPeriodClosed,
      emDeficit: ctx.isDeficit,
      tetoLivreDisponivel: formatBRL(ctx.availableToSpendCents),
      tetoDiarioAtual: formatBRL(ctx.dailyCeilingCents),
      tetoLivrePlanejado: formatBRL(ctx.plannedFreeCeilingCents),
      receitasPagas: formatBRL(ctx.periodRevenuesCents),
      receitasPendentes: formatBRL(ctx.periodPendingRevenuesCents),
      gastosFixos: formatBRL(ctx.periodFixedExpensesCents),
      gastosLivresVariaveis: formatBRL(ctx.periodVariableExpensesCents),
      saldoEmCaixa: formatBRL(ctx.currentCashBalanceCents),
      reservaAcumulada: formatBRL(ctx.reserveBalanceCents),
      pendenciasCiclosAnteriores: formatBRL(ctx.overduePriorExpensesCents ?? 0),
      parcelasNoCiclo: formatBRL(ctx.periodInstallmentExpensesCents ?? 0),
      maioresCategoriasDespesa: ctx.topCategories.map((c) => ({
        categoria: c.name,
        total: formatBRL(c.totalCents),
      })),
      ...(extraServerInsights
        ? {
            alertasDeRisco: extraServerInsights.risksSummary,
            proximosCompromissos: extraServerInsights.upcomingSummary,
            metasAtivas: extraServerInsights.goalsSummary,
          }
        : {}),
      categoriasDisponiveis: ctx.availableCategories.filter(
        (c) => c.type === 'despesa' || c.type === 'ambos'
      ),
    };

    const contextIntro =
      contextTrust === 'server-verified'
        ? 'Contexto financeiro verificado no servidor desta conta (contextTrust=server-verified; JSON):'
        : 'Contexto financeiro informado pelo cliente (não verificado pelo servidor; contextTrust=client-reported-unverified; JSON):';

    const contents = [
      `${contextIntro}\n${JSON.stringify(contextSummary)}`,
      history.length > 0
        ? `Histórico recente:\n${history
            .map((m) => `${m.sender === 'user' ? 'Usuário' : 'Teto IA'}: ${m.text}`)
            .join('\n')}`
        : '',
      `Pergunta atual do usuário: ${prompt}`,
    ]
      .filter(Boolean)
      .join('\n\n');

    const requestTimeoutMs =
      typeof options.requestTimeoutMs === 'number' &&
      Number.isFinite(options.requestTimeoutMs) &&
      options.requestTimeoutMs > 0
        ? options.requestTimeoutMs
        : DEFAULT_GEMINI_TIMEOUT_MS;

    try {
      const ai: GeminiClientLike = options.geminiClientFactory
        ? options.geminiClientFactory(apiKey)
        : new GoogleGenAI({
            apiKey,
            httpOptions: {
              timeout: requestTimeoutMs,
              headers: {
                'User-Agent': 'aistudio-build',
              },
            },
          });

      const candidateModels = ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'] as const;
      let response: { text?: string } | null = null;
      let lastModelError: unknown = null;

      for (const modelName of candidateModels) {
        try {
          response = await withTimeout(
            ai.models.generateContent({
              model: modelName,
              contents,
              config: {
                systemInstruction,
                responseMimeType: 'application/json',
                responseSchema: {
                  type: Type.OBJECT,
                  properties: {
                    replyText: {
                      type: Type.STRING,
                      description:
                        'Resposta direta e concisa em português brasileiro baseada exclusivamente no contexto fornecido.',
                    },
                    simulationKind: {
                      type: Type.STRING,
                      description: 'Valores possíveis: "nenhum", "despesa", "reserva".',
                    },
                    simulationAmountCents: {
                      type: Type.INTEGER,
                      description:
                        'Valor simulado exato em centavos (ex: 5500 para R$ 55,00), ou 0 se não houver valor único explícito.',
                    },
                    suggestedDescription: {
                      type: Type.STRING,
                      description:
                        'Descrição curta da despesa sugerida caso simulationKind seja "despesa".',
                    },
                    suggestedCategoryId: {
                      type: Type.STRING,
                      description: 'ID da categoria mais adequada dentre categoriasDisponiveis.',
                    },
                  },
                  required: ['replyText', 'simulationKind', 'simulationAmountCents'],
                },
              },
            }),
            requestTimeoutMs
          );
          break;
        } catch (err) {
          lastModelError = err;
          const errStr = err instanceof Error ? `${err.name} ${err.message}` : String(err);
          const isAuthOrInvalidConfig =
            /401|403|API_KEY_INVALID|PERMISSION_DENIED|INVALID_ARGUMENT/i.test(errStr);
          const isUnavailableOrTransient =
            !isAuthOrInvalidConfig &&
            /404|NOT_FOUND|not found|not supported|500|502|503|504|429|UNAVAILABLE|RESOURCE_EXHAUSTED|DEADLINE_EXCEEDED|INTERNAL|high demand|overloaded|timeout|timed out|abort|ECONNRESET|fetch failed/i.test(
              errStr
            );
          if (!isUnavailableOrTransient) {
            throw err;
          }
        }
      }

      if (!response) {
        throw lastModelError ?? new Error('Modelo Gemini indisponível temporariamente.');
      }

      const rawText = typeof response.text === 'string' ? response.text.trim() : '';
      if (!rawText) {
        throw new Error('Resposta vazia retornada pelo modelo Gemini.');
      }
      const cleanJsonText = rawText
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();

      let parsedRaw: unknown;
      try {
        parsedRaw = JSON.parse(cleanJsonText);
      } catch {
        throw new Error('Resposta JSON malformada retornada pelo modelo.');
      }

      if (!isPlainObject(parsedRaw)) {
        throw new Error('Estrutura de resposta inválida retornada pelo modelo.');
      }

      const parsed = parsedRaw as {
        replyText?: unknown;
        simulationKind?: unknown;
        simulationAmountCents?: unknown;
        suggestedDescription?: unknown;
        suggestedCategoryId?: unknown;
      };

      const validation = validateGeminiSimulationResponse(interpretation, {
        simulationKind: parsed.simulationKind,
        simulationAmountCents: parsed.simulationAmountCents,
      });

      if (validation.rejectedDivergence) {
        const safeReply = buildDivergentSimulationClarification(
          interpretation,
          validation.rejectionReason,
          ctx
        );
        res.json({
          mode: 'gemini',
          contextTrust,
          simulationRejected: true,
          analysis: {
            replyText: safeReply,
          },
        });
        return;
      }

      const replyText =
        typeof parsed.replyText === 'string' && parsed.replyText.trim()
          ? stripControlChars(parsed.replyText).slice(0, 1200)
          : `Seu teto livre atual é ${formatBRL(ctx.availableToSpendCents)} (${formatBRL(
              ctx.dailyCeilingCents
            )}/dia).`;

      if (
        validation.validSimulation &&
        validation.simulationAmountCents > 0 &&
        validation.simulationAmountCents <= MAX_SIMULATION_CENTS &&
        (validation.simulationKind === 'despesa' || validation.simulationKind === 'reserva')
      ) {
        const simCents = validation.simulationAmountCents;
        const kind = validation.simulationKind;
        const projectedFreeCents = ctx.availableToSpendCents - simCents;
        const projectedDailyCents =
          ctx.remainingDays > 0 ? truncateCentsPerDay(projectedFreeCents, ctx.remainingDays) : 0;
        const daysImpact =
          ctx.dailyCeilingCents > 0
            ? (simCents / ctx.dailyCeilingCents).toFixed(1).replace('.', ',')
            : '—';
        const impactBarPercent =
          ctx.availableToSpendCents > 0
            ? Math.min(100, Math.max(8, Math.round((simCents / ctx.availableToSpendCents) * 100)))
            : 100;

        const validCat = ctx.availableCategories.find(
          (c) =>
            c.id === parsed.suggestedCategoryId &&
            (c.type === 'despesa' || c.type === 'ambos')
        );
        const suggestedDesc =
          kind === 'despesa' && typeof parsed.suggestedDescription === 'string'
            ? stripControlChars(parsed.suggestedDescription).slice(0, 80) ||
              'Gasto Simulado via Teto IA'
            : kind === 'despesa'
            ? 'Gasto Simulado via Teto IA'
            : undefined;

        res.json({
          mode: 'gemini',
          contextTrust,
          analysis: {
            replyText,
            decisionTitle:
              kind === 'reserva'
                ? `Simulação de Aporte (${formatBRL(simCents)})`
                : `Impacto (${formatBRL(simCents)})`,
            amountCents: simCents,
            daysImpactText: daysImpact === '—' ? 'Sem teto ativo' : `-${daysImpact} dias de teto`,
            impactBarPercent,
            projectedFreeCents,
            projectedDailyCents,
            decisionSummary:
              projectedFreeCents >= 0
                ? `Se confirmar agora, seu saldo livre ficará em ${formatBRL(
                    projectedFreeCents
                  )} (${formatBRL(projectedDailyCents)}/dia).`
                : `Atenção: esse valor ultrapassa seu teto livre atual em ${formatBRL(
                    Math.abs(projectedFreeCents)
                  )}, zerando o teto diário do ciclo.`,
            suggestedDescription: suggestedDesc,
            suggestedCategoryId: kind === 'despesa' ? validCat?.id : undefined,
          },
        });
        return;
      }

      res.json({
        mode: 'gemini',
        contextTrust,
        analysis: {
          replyText,
        },
      });
    } catch (error) {
      const rawMsg = error instanceof Error ? error.message : 'Erro desconhecido';
      const safeLogMsg = apiKey ? rawMsg.split(apiKey).join('[REDACTED]') : rawMsg;
      console.error('Erro na chamada Gemini:', safeLogMsg.slice(0, 180));
      const isTimeout = /timeout|timed out|DEADLINE_EXCEEDED/i.test(rawMsg);
      const isOverloaded = /503|429|UNAVAILABLE|RESOURCE_EXHAUSTED|high demand|overloaded/i.test(
        rawMsg
      );
      res.status(502).json({
        error: isTimeout
          ? 'O servidor Gemini demorou além do limite para responder. Tente novamente ou use o Simulador Local.'
          : isOverloaded
          ? 'O serviço Gemini está temporariamente com alta demanda. Tente novamente em instantes ou use o Simulador Local.'
          : 'Não foi possível concluir a consulta no servidor Gemini agora.',
        retryable: true,
      });
    }
  });

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Rota da API não encontrada.' });
  });

  if (options.enableVite !== false) {
    if (!isProduction) {
      const { createServer: createViteServer } = await import('vite');
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: 'spa',
      });
      app.use(vite.middlewares);
    } else {
      const distDir = path.resolve(__dirname, 'dist');
      app.use(express.static(distDir));
      app.get('*', (req, res) => {
        if (req.path === '/api' || req.path.startsWith('/api/')) {
          res.status(404).json({ error: 'Rota da API não encontrada.' });
          return;
        }
        const indexHtml = path.join(distDir, 'index.html');
        if (fs.existsSync(indexHtml)) {
          res.sendFile(indexHtml);
        } else {
          res.status(404).send('Build not found. Run npm run build first.');
        }
      });
    }
  }

  return app;
}

export async function createServer(): Promise<void> {
  const app = await createApp({ enableVite: true });
  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`TETO server listening on http://0.0.0.0:${PORT}`);
  });

  const shutdown = async () => {
    server.close();
    const db = app.locals.db as DatabaseClient | undefined;
    if (db) {
      await db.close().catch(() => undefined);
    }
  };
  process.once('SIGINT', () => {
    void shutdown();
  });
  process.once('SIGTERM', () => {
    void shutdown();
  });
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectExecution) {
  void createServer();
}
