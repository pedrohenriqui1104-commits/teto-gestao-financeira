import {
  createDemoWorkspaceForAccount,
  createEmptyWorkspace,
  DEFAULT_CATEGORIES,
  DEMO_ACCOUNTS,
} from '../data/seedData.ts';
import { getTodayISO, isValidISODate, isValidOccurredAt } from '../domain/formatters.ts';
import type {
  AppSession,
  BudgetProfile,
  Category,
  Goal,
  GoalAllocation,
  GoalAllocationType,
  LocalAccount,
  PublicAccountSummary,
  QuarantineRecordKind,
  ReconciliationQuarantineEntry,
  RecurringRule,
  ReserveMovement,
  Transaction,
  WorkspaceState,
} from '../domain/types.ts';

const ACCOUNTS_KEY = 'teto_local_accounts_v2';
const SESSION_KEY = 'teto_active_session_v2';
const WORKSPACE_PREFIX = 'teto_workspace_v2_';

export const CURRENT_WORKSPACE_VERSION = 3;

export interface StorageWriteResult {
  ok: boolean;
  error?: string;
}

export interface RecoveryIssue {
  kind:
    | 'transaction'
    | 'recurringRule'
    | 'reserveMovement'
    | 'goal'
    | 'goalAllocation'
    | 'reconciliationQuarantine'
    | 'category'
    | 'settings'
    | 'schema';
  index?: number;
  itemId?: string;
  reason: string;
}

export interface RecoveryReport {
  hadCorruption: boolean;
  hadPartialRecovery: boolean;
  migratedFromVersion?: number;
  rejectedCount: number;
  repairedCount: number;
  issues: RecoveryIssue[];
  rawSnapshotPreserved: boolean;
  rawSnapshotKey?: string;
}

export interface StorageLoadResult {
  ok: boolean;
  workspace: WorkspaceState;
  error?: string;
  recoveryReport?: RecoveryReport;
}

export interface BackupValidationResult {
  ok: true;
  workspace: WorkspaceState;
  summary: {
    transactionsCount: number;
    recurringRulesCount: number;
    reserveMovementsCount: number;
    goalsCount: number;
    categoriesCount: number;
  };
}

export interface BackupValidationError {
  ok: false;
  error: string;
}

const VALID_ALLOCATION_TYPES: ReadonlySet<GoalAllocationType> = new Set([
  'aporte_reserva',
  'alocacao_livre',
  'transferencia_entrada',
  'transferencia_saida',
  'devolucao_reserva',
  'resgate',
  'ajuste_migracao',
]);

const VALID_QUARANTINE_KINDS: ReadonlySet<QuarantineRecordKind> = new Set([
  'reserve_movement_goal_orphan',
  'goal_allocation_orphan',
  'goal_allocation_duplicate',
  'goal_allocation_related_goal_orphan',
]);

const KNOWN_WORKSPACE_KEYS: ReadonlySet<string> = new Set([
  'version',
  'isDemoData',
  'transactions',
  'recurringRules',
  'skippedOccurrenceKeys',
  'categories',
  'reserveMovements',
  'goals',
  'goalAllocations',
  'reconciliationQuarantine',
  'profile',
  'settings',
]);

/**
 * SHA-256 em TypeScript puro para uso em ambientes sem crypto.subtle (ex: HTTP não-localhost)
 * e migração síncrona de contas legadas. Primariamente usamos crypto.subtle quando disponível.
 * Nota de produção: em backend real, substituir por Argon2id, scrypt ou bcrypt com sessões HTTP-only.
 */
function sha256HexSync(message: string): string {
  const bytes = new TextEncoder().encode(message);
  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);
  const H = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);

  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);

  const W = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      W[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(W[i - 15], 7) ^ rotr(W[i - 15], 18) ^ (W[i - 15] >>> 3);
      const s1 = rotr(W[i - 2], 17) ^ rotr(W[i - 2], 19) ^ (W[i - 2] >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
    }

    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i] + W[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    H[0] = (H[0] + a) >>> 0;
    H[1] = (H[1] + b) >>> 0;
    H[2] = (H[2] + c) >>> 0;
    H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0;
    H[5] = (H[5] + f) >>> 0;
    H[6] = (H[6] + g) >>> 0;
    H[7] = (H[7] + h) >>> 0;
  }

  return Array.from(H)
    .map((word) => word.toString(16).padStart(8, '0'))
    .join('');
}

function generateSalt(): string {
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    const arr = new Uint8Array(12);
    globalThis.crypto.getRandomValues(arr);
    return Array.from(arr)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  return `salt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export async function hashPasswordWithSalt(password: string, salt: string): Promise<string> {
  const payload = `${salt}:${password}`;
  if (typeof globalThis.crypto?.subtle?.digest === 'function') {
    const encoded = new TextEncoder().encode(payload);
    const digest = await globalThis.crypto.subtle.digest('SHA-256', encoded);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  return sha256HexSync(payload);
}

export function validatePasswordStrength(password: string): { ok: true } | { ok: false; error: string } {
  if (typeof password !== 'string' || password.length < 8) {
    return { ok: false, error: 'A senha deve ter pelo menos 8 caracteres.' };
  }
  if (!/[A-Za-z]/.test(password) || !/\d/.test(password)) {
    return {
      ok: false,
      error: 'A senha deve combinar letras e números para maior segurança.',
    };
  }
  const weakPatterns = new Set(['12345678', '123456789', 'password1', 'senha123', 'qwerty123', 'abc12345']);
  if (weakPatterns.has(password.toLowerCase())) {
    return {
      ok: false,
      error: 'Escolha uma senha menos previsível (evite sequências comuns).',
    };
  }
  return { ok: true };
}

function isValidTransaction(raw: unknown): raw is Transaction {
  if (!raw || typeof raw !== 'object') return false;
  const tx = raw as Partial<Transaction>;
  if (typeof tx.id !== 'string' || !tx.id.trim()) return false;
  if (tx.type !== 'receita' && tx.type !== 'despesa') return false;
  if (typeof tx.description !== 'string' || !tx.description.trim()) return false;
  if (typeof tx.amountCents !== 'number' || !Number.isInteger(tx.amountCents) || tx.amountCents <= 0) {
    return false;
  }
  if (typeof tx.date !== 'string' || !isValidISODate(tx.date)) return false;
  if (typeof tx.categoryId !== 'string' || !tx.categoryId.trim()) return false;
  if (tx.status !== 'pago' && tx.status !== 'pendente' && tx.status !== 'cancelado') return false;
  if (tx.budgetKind !== undefined && tx.budgetKind !== 'livre' && tx.budgetKind !== 'fixo') {
    return false;
  }
  return true;
}

function isValidCategory(raw: unknown): raw is Category {
  if (!raw || typeof raw !== 'object') return false;
  const cat = raw as Partial<Category>;
  if (typeof cat.id !== 'string' || !cat.id.trim()) return false;
  if (typeof cat.name !== 'string' || !cat.name.trim()) return false;
  if (cat.type !== 'receita' && cat.type !== 'despesa' && cat.type !== 'ambos') return false;
  if (typeof cat.color !== 'string' || !cat.color.trim()) return false;
  return true;
}

function isValidRecurringRule(raw: unknown): raw is RecurringRule {
  if (!raw || typeof raw !== 'object') return false;
  const r = raw as Partial<RecurringRule>;
  if (typeof r.id !== 'string' || !r.id.trim()) return false;
  if (r.type !== 'receita' && r.type !== 'despesa') return false;
  if (typeof r.description !== 'string' || !r.description.trim()) return false;
  if (typeof r.amountCents !== 'number' || !Number.isInteger(r.amountCents) || r.amountCents <= 0) {
    return false;
  }
  if (typeof r.categoryId !== 'string' || !r.categoryId.trim()) return false;
  if (
    r.frequency !== 'semanal' &&
    r.frequency !== 'quinzenal' &&
    r.frequency !== 'mensal' &&
    r.frequency !== 'anual'
  ) {
    return false;
  }
  if (typeof r.startDate !== 'string' || !isValidISODate(r.startDate)) return false;
  if (r.endDate !== undefined && (typeof r.endDate !== 'string' || !isValidISODate(r.endDate))) {
    return false;
  }
  if (r.endDate !== undefined && r.endDate < r.startDate) {
    return false;
  }
  if (r.defaultStatus !== 'pago' && r.defaultStatus !== 'pendente') return false;
  if (typeof r.active !== 'boolean') return false;
  return true;
}

function isValidReserveMovement(raw: unknown): raw is ReserveMovement {
  if (!raw || typeof raw !== 'object') return false;
  const m = raw as Partial<ReserveMovement>;
  if (typeof m.id !== 'string' || !m.id.trim()) return false;
  if (m.type !== 'aporte' && m.type !== 'resgate') return false;
  if (typeof m.amountCents !== 'number' || !Number.isInteger(m.amountCents) || m.amountCents <= 0) {
    return false;
  }
  if (typeof m.date !== 'string' || !isValidISODate(m.date)) return false;
  if (typeof m.description !== 'string') return false;
  if (m.status !== undefined && m.status !== 'ativo' && m.status !== 'cancelado') return false;
  if (m.isReversal !== undefined && typeof m.isReversal !== 'boolean') return false;
  if (m.relatedMovementId !== undefined && typeof m.relatedMovementId !== 'string') return false;
  if (m.reversedById !== undefined && typeof m.reversedById !== 'string') return false;
  return true;
}

function isValidGoal(raw: unknown): raw is Goal {
  if (!raw || typeof raw !== 'object') return false;
  const g = raw as Partial<Goal>;
  if (typeof g.id !== 'string' || !g.id.trim()) return false;
  if (typeof g.title !== 'string' || !g.title.trim()) return false;
  if (typeof g.targetCents !== 'number' || !Number.isInteger(g.targetCents) || g.targetCents <= 0) {
    return false;
  }
  if (typeof g.savedCents !== 'number' || !Number.isInteger(g.savedCents) || g.savedCents < 0) {
    return false;
  }
  if (g.isArchived !== undefined && typeof g.isArchived !== 'boolean') return false;
  if (g.archivedAt !== undefined && typeof g.archivedAt !== 'string') return false;
  return true;
}

function isValidGoalAllocation(raw: unknown): raw is GoalAllocation {
  if (!raw || typeof raw !== 'object') return false;
  const a = raw as Partial<GoalAllocation>;
  if (typeof a.id !== 'string' || !a.id.trim()) return false;
  if (typeof a.goalId !== 'string' || !a.goalId.trim()) return false;
  if (!a.type || !VALID_ALLOCATION_TYPES.has(a.type)) return false;
  if (typeof a.amountCents !== 'number' || !Number.isInteger(a.amountCents) || a.amountCents <= 0) {
    return false;
  }
  if (typeof a.date !== 'string' || !isValidISODate(a.date)) return false;
  if (typeof a.description !== 'string') return false;
  return true;
}

function isValidQuarantineEntry(raw: unknown): raw is ReconciliationQuarantineEntry {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const q = raw as Partial<ReconciliationQuarantineEntry>;
  if (typeof q.id !== 'string' || !q.id.trim()) return false;
  if (!q.kind || !VALID_QUARANTINE_KINDS.has(q.kind)) return false;
  if (typeof q.originalRecordId !== 'string' || !q.originalRecordId.trim()) return false;
  if (q.correctedRecordId !== undefined && (typeof q.correctedRecordId !== 'string' || !q.correctedRecordId.trim())) {
    return false;
  }
  if (typeof q.reason !== 'string' || !q.reason.trim()) return false;
  if (typeof q.identifiedAt !== 'string' || !isValidISODate(q.identifiedAt)) return false;
  if (typeof q.reconciledAt !== 'string' || !q.reconciledAt.trim()) return false;
  if (q.goalId !== undefined && (typeof q.goalId !== 'string' || !q.goalId.trim())) return false;
  if (q.relatedGoalId !== undefined && (typeof q.relatedGoalId !== 'string' || !q.relatedGoalId.trim())) return false;
  if (
    q.reserveMovementId !== undefined &&
    (typeof q.reserveMovementId !== 'string' || !q.reserveMovementId.trim())
  ) {
    return false;
  }
  if (
    q.amountCents !== undefined &&
    (typeof q.amountCents !== 'number' || !Number.isInteger(q.amountCents) || q.amountCents < 0)
  ) {
    return false;
  }
  if (!q.snapshot || typeof q.snapshot !== 'object' || Array.isArray(q.snapshot)) return false;
  return true;
}

function getFallbackWorkspace(account?: LocalAccount): WorkspaceState {
  if (account?.isDemo) {
    return createDemoWorkspaceForAccount(account.id);
  }
  return createEmptyWorkspace(
    account
      ? {
          name: account.name,
          email: account.email,
          roleLabel: account.roleLabel,
        }
      : undefined
  );
}

export interface InspectRecoveryOutcome {
  ok: true;
  workspace: WorkspaceState;
  report: RecoveryReport;
}

export interface InspectRecoveryFailure {
  ok: false;
  error: string;
}

/**
 * Inspeciona e recupera com segurança um estado salvo (incluindo migração v1/v2 -> v3),
 * registrando cada registro inválido ou referência órfã sem descartar silenciosamente.
 */
export function inspectAndRecoverWorkspace(
  raw: unknown,
  account?: LocalAccount,
  options?: { emailOverride?: string }
): InspectRecoveryOutcome | InspectRecoveryFailure {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Estrutura raiz inválida ou incompatível.' };
  }

  const candidate = raw as Partial<WorkspaceState>;
  if (!Array.isArray(candidate.transactions) || !Array.isArray(candidate.categories)) {
    return {
      ok: false,
      error: 'Dados corrompidos: listas obrigatórias de movimentações ou categorias ausentes.',
    };
  }

  const fallback = getFallbackWorkspace(account);
  const issues: RecoveryIssue[] = [];
  let rejectedCount = 0;
  let repairedCount = 0;

  for (const key of Object.keys(raw as Record<string, unknown>)) {
    if (!KNOWN_WORKSPACE_KEYS.has(key)) {
      repairedCount += 1;
      issues.push({
        kind: 'schema',
        itemId: key,
        reason: `Campo raiz desconhecido ("${key}") identificado e ignorado na migração/recuperação sem perda dos dados reconhecidos.`,
      });
    }
  }

  // 1) Categorias (deduplicadas)
  const validCategories: Category[] = [];
  const seenCategoryIds = new Set<string>();
  candidate.categories.forEach((rawCat, index) => {
    if (!isValidCategory(rawCat)) {
      rejectedCount += 1;
      issues.push({ kind: 'category', index, reason: 'Categoria com campos obrigatórios inválidos.' });
      return;
    }
    if (seenCategoryIds.has(rawCat.id)) {
      rejectedCount += 1;
      issues.push({ kind: 'category', index, itemId: rawCat.id, reason: 'ID de categoria duplicado.' });
      return;
    }
    seenCategoryIds.add(rawCat.id);
    validCategories.push(rawCat);
  });

  if (validCategories.length === 0) {
    repairedCount += 1;
    issues.push({
      kind: 'category',
      reason: 'Nenhuma categoria válida encontrada; categorias padrão foram restauradas.',
    });
    for (const def of DEFAULT_CATEGORIES) {
      validCategories.push({ ...def });
      seenCategoryIds.add(def.id);
    }
  }

  const fallbackCatId =
    validCategories.find((c) => c.id === 'cat-outros')?.id ?? validCategories[0].id;

  // 2) Movimentações
  const validTransactions: Transaction[] = [];
  const seenTxIds = new Set<string>();
  candidate.transactions.forEach((rawTx, index) => {
    if (!isValidTransaction(rawTx)) {
      rejectedCount += 1;
      issues.push({
        kind: 'transaction',
        index,
        reason: 'Lançamento inválido (data, valor não positivo ou campo obrigatório ausente).',
      });
      return;
    }
    if (seenTxIds.has(rawTx.id)) {
      rejectedCount += 1;
      issues.push({
        kind: 'transaction',
        index,
        itemId: rawTx.id,
        reason: 'Lançamento com ID duplicado removido para evitar contagem dupla.',
      });
      return;
    }
    seenTxIds.add(rawTx.id);

    let nextTx: Transaction = { ...rawTx };
    if (nextTx.occurredAt !== undefined && !isValidOccurredAt(nextTx.occurredAt)) {
      repairedCount += 1;
      issues.push({
        kind: 'transaction',
        index,
        itemId: nextTx.id,
        reason: 'Horário (occurredAt) inválido removido sem alterar data nem valor.',
      });
      nextTx = { ...nextTx, occurredAt: undefined };
    }
    if (!seenCategoryIds.has(nextTx.categoryId)) {
      repairedCount += 1;
      issues.push({
        kind: 'transaction',
        index,
        itemId: nextTx.id,
        reason: `Categoria inexistente (${nextTx.categoryId}) redirecionada para categoria padrão.`,
      });
      nextTx = { ...nextTx, categoryId: fallbackCatId };
    }
    validTransactions.push(nextTx);
  });

  // Verifica referências de estorno quebradas após coletar todos os IDs válidos
  for (let i = 0; i < validTransactions.length; i++) {
    const tx = validTransactions[i];
    if (tx.reversedById && !seenTxIds.has(tx.reversedById)) {
      repairedCount += 1;
      issues.push({
        kind: 'transaction',
        index: i,
        itemId: tx.id,
        reason: `Vínculo de estorno quebrado (${tx.reversedById}) removido preservando status cancelado.`,
      });
      validTransactions[i] = { ...tx, reversedById: undefined };
    } else if (tx.isReversal && tx.relatedTransactionId && !seenTxIds.has(tx.relatedTransactionId)) {
      repairedCount += 1;
      issues.push({
        kind: 'transaction',
        index: i,
        itemId: tx.id,
        reason: `Estorno referencia transação original ausente (${tx.relatedTransactionId}).`,
      });
    }
  }

  // 3) Regras recorrentes
  const validRules: RecurringRule[] = [];
  const seenRuleIds = new Set<string>();
  if (candidate.recurringRules !== undefined && !Array.isArray(candidate.recurringRules)) {
    rejectedCount += 1;
    issues.push({ kind: 'recurringRule', reason: 'Lista de recorrências malformada.' });
  } else if (Array.isArray(candidate.recurringRules)) {
    candidate.recurringRules.forEach((rawRule, index) => {
      if (!isValidRecurringRule(rawRule)) {
        rejectedCount += 1;
        issues.push({
          kind: 'recurringRule',
          index,
          reason: 'Regra recorrente inválida ignorada.',
        });
        return;
      }
      if (seenRuleIds.has(rawRule.id)) {
        rejectedCount += 1;
        issues.push({
          kind: 'recurringRule',
          index,
          itemId: rawRule.id,
          reason: 'ID de regra recorrente duplicado.',
        });
        return;
      }
      seenRuleIds.add(rawRule.id);
      let nextRule = { ...rawRule };
      if (!seenCategoryIds.has(nextRule.categoryId)) {
        repairedCount += 1;
        issues.push({
          kind: 'recurringRule',
          index,
          itemId: nextRule.id,
          reason: `Categoria inexistente (${nextRule.categoryId}) na recorrência redirecionada.`,
        });
        nextRule = { ...nextRule, categoryId: fallbackCatId };
      }
      validRules.push(nextRule);
    });
  }

  // 4) Metas (antes da reserva para validar referências de goalId)
  const validGoals: Goal[] = [];
  const seenGoalIds = new Set<string>();
  if (candidate.goals !== undefined && !Array.isArray(candidate.goals)) {
    rejectedCount += 1;
    issues.push({ kind: 'goal', reason: 'Lista de metas malformada.' });
  } else if (Array.isArray(candidate.goals)) {
    candidate.goals.forEach((rawGoal, index) => {
      if (!isValidGoal(rawGoal)) {
        rejectedCount += 1;
        issues.push({ kind: 'goal', index, reason: 'Meta financeira com campos inválidos.' });
        return;
      }
      if (seenGoalIds.has(rawGoal.id)) {
        rejectedCount += 1;
        issues.push({ kind: 'goal', index, itemId: rawGoal.id, reason: 'ID de meta duplicado.' });
        return;
      }
      seenGoalIds.add(rawGoal.id);
      validGoals.push({ ...rawGoal });
    });
  }

  // 5) Movimentações da reserva
  const validReserve: ReserveMovement[] = [];
  const seenResIds = new Set<string>();
  if (candidate.reserveMovements !== undefined && !Array.isArray(candidate.reserveMovements)) {
    rejectedCount += 1;
    issues.push({ kind: 'reserveMovement', reason: 'Lista de movimentações da reserva malformada.' });
  } else if (Array.isArray(candidate.reserveMovements)) {
    candidate.reserveMovements.forEach((rawMov, index) => {
      if (!isValidReserveMovement(rawMov)) {
        rejectedCount += 1;
        issues.push({
          kind: 'reserveMovement',
          index,
          reason: 'Movimentação da reserva inválida.',
        });
        return;
      }
      if (seenResIds.has(rawMov.id)) {
        rejectedCount += 1;
        issues.push({
          kind: 'reserveMovement',
          index,
          itemId: rawMov.id,
          reason: 'Movimentação da reserva com ID duplicado.',
        });
        return;
      }
      seenResIds.add(rawMov.id);

      let nextMov: ReserveMovement = { ...rawMov };
      if (nextMov.occurredAt !== undefined && !isValidOccurredAt(nextMov.occurredAt)) {
        repairedCount += 1;
        issues.push({
          kind: 'reserveMovement',
          index,
          itemId: nextMov.id,
          reason: 'Horário (occurredAt) inválido removido da movimentação da reserva.',
        });
        nextMov = { ...nextMov, occurredAt: undefined };
      }
      if (nextMov.goalId && !seenGoalIds.has(nextMov.goalId)) {
        repairedCount += 1;
        issues.push({
          kind: 'reserveMovement',
          index,
          itemId: nextMov.id,
          reason: `Vínculo com meta inexistente (${nextMov.goalId}) removido preservando o valor na reserva.`,
        });
        nextMov = { ...nextMov, goalId: undefined };
      }
      validReserve.push(nextMov);
    });
  }

  // Verifica referências de estorno quebradas na reserva sem reativar movimentações canceladas
  for (let i = 0; i < validReserve.length; i++) {
    const mov = validReserve[i];
    if (mov.reversedById && !seenResIds.has(mov.reversedById)) {
      repairedCount += 1;
      issues.push({
        kind: 'reserveMovement',
        index: i,
        itemId: mov.id,
        reason: `Vínculo de estorno na reserva quebrado (${mov.reversedById}) removido preservando status cancelado.`,
      });
      validReserve[i] = { ...mov, reversedById: undefined };
    } else if (mov.isReversal && mov.relatedMovementId && !seenResIds.has(mov.relatedMovementId)) {
      repairedCount += 1;
      issues.push({
        kind: 'reserveMovement',
        index: i,
        itemId: mov.id,
        reason: `Estorno na reserva referencia movimentação original ausente (${mov.relatedMovementId}).`,
      });
    }
  }

  // 6) Alocações de metas (v3+)
  const rawVersion = typeof candidate.version === 'number' ? candidate.version : 1;
  const migratedFromVersion = rawVersion < CURRENT_WORKSPACE_VERSION ? rawVersion : undefined;

  const validAllocations: GoalAllocation[] = [];
  const seenAllocIds = new Set<string>();
  if (Array.isArray(candidate.goalAllocations)) {
    candidate.goalAllocations.forEach((rawAlloc, index) => {
      if (!isValidGoalAllocation(rawAlloc)) {
        rejectedCount += 1;
        issues.push({
          kind: 'goalAllocation',
          index,
          reason: 'Registro de alocação de meta inválido.',
        });
        return;
      }
      if (seenAllocIds.has(rawAlloc.id)) {
        rejectedCount += 1;
        issues.push({
          kind: 'goalAllocation',
          index,
          itemId: rawAlloc.id,
          reason: 'ID de alocação de meta duplicado.',
        });
        return;
      }
      if (!seenGoalIds.has(rawAlloc.goalId)) {
        rejectedCount += 1;
        issues.push({
          kind: 'goalAllocation',
          index,
          itemId: rawAlloc.id,
          reason: `Alocação referenciava meta inexistente (${rawAlloc.goalId}).`,
        });
        return;
      }
      seenAllocIds.add(rawAlloc.id);
      let nextAlloc = { ...rawAlloc };
      if (nextAlloc.occurredAt !== undefined && !isValidOccurredAt(nextAlloc.occurredAt)) {
        repairedCount += 1;
        nextAlloc = { ...nextAlloc, occurredAt: undefined };
      }
      if (nextAlloc.relatedGoalId && !seenGoalIds.has(nextAlloc.relatedGoalId)) {
        repairedCount += 1;
        nextAlloc = { ...nextAlloc, relatedGoalId: undefined };
      }
      validAllocations.push(nextAlloc);
    });
  } else if (migratedFromVersion !== undefined && validGoals.some((g) => !g.isArchived && g.savedCents > 0)) {
    // Migração conservadora v1/v2 -> v3: só cria histórico inicial automático se reserva comportar o total
    const reserveTotal = validReserve.reduce((acc, m) => {
      if (m.status === 'cancelado' || m.isReversal) return acc;
      return acc + (m.type === 'aporte' ? m.amountCents : -m.amountCents);
    }, 0);
    const goalsTotal = validGoals.reduce(
      (acc, g) => acc + (g.isArchived ? 0 : g.savedCents),
      0
    );
    if (goalsTotal <= reserveTotal) {
      const today = getTodayISO();
      const nowIso = new Date().toISOString();
      for (const g of validGoals) {
        if (!g.isArchived && g.savedCents > 0) {
          validAllocations.push({
            id: `alloc_v3_${g.id}`,
            goalId: g.id,
            type: 'ajuste_migracao',
            amountCents: g.savedCents,
            date: today,
            description: `Saldo migrado da versão ${rawVersion} para "${g.title}"`,
            createdAt: nowIso,
          });
        }
      }
    }
  }

  // 6b) Quarentena de conciliação (v3+)
  const validQuarantine: ReconciliationQuarantineEntry[] = [];
  const seenQuarantineIds = new Set<string>();
  if (
    candidate.reconciliationQuarantine !== undefined &&
    !Array.isArray(candidate.reconciliationQuarantine)
  ) {
    rejectedCount += 1;
    issues.push({
      kind: 'reconciliationQuarantine',
      reason: 'Lista de quarentena de conciliação malformada.',
    });
  } else if (Array.isArray(candidate.reconciliationQuarantine)) {
    candidate.reconciliationQuarantine.forEach((rawEntry, index) => {
      if (!isValidQuarantineEntry(rawEntry)) {
        rejectedCount += 1;
        issues.push({
          kind: 'reconciliationQuarantine',
          index,
          reason: 'Registro de quarentena de conciliação inválido.',
        });
        return;
      }
      if (seenQuarantineIds.has(rawEntry.id)) {
        rejectedCount += 1;
        issues.push({
          kind: 'reconciliationQuarantine',
          index,
          itemId: rawEntry.id,
          reason: 'ID de registro em quarentena duplicado.',
        });
        return;
      }
      seenQuarantineIds.add(rawEntry.id);
      validQuarantine.push({
        ...rawEntry,
        snapshot: { ...rawEntry.snapshot },
      });
    });
  }

  // 7) Skipped keys & settings
  const validSkipped: string[] = [];
  if (candidate.skippedOccurrenceKeys !== undefined && !Array.isArray(candidate.skippedOccurrenceKeys)) {
    rejectedCount += 1;
    issues.push({
      kind: 'settings',
      reason: 'Lista de ocorrências ignoradas (skippedOccurrenceKeys) malformada.',
    });
  } else if (Array.isArray(candidate.skippedOccurrenceKeys)) {
    const seenSkipped = new Set<string>();
    candidate.skippedOccurrenceKeys.forEach((rawKey, idx) => {
      if (typeof rawKey !== 'string' || !rawKey.trim()) {
        rejectedCount += 1;
        issues.push({
          kind: 'settings',
          index: idx,
          reason: 'Chave de ocorrência ignorada inválida descartada.',
        });
        return;
      }
      const trimmedKey = rawKey.trim();
      if (!seenSkipped.has(trimmedKey)) {
        seenSkipped.add(trimmedKey);
        validSkipped.push(trimmedKey);
      }
    });
  }

  const rawClosingDay = candidate.settings?.cycleClosingDay;
  let cycleClosingDay = 0;
  if (
    typeof rawClosingDay === 'number' &&
    Number.isInteger(rawClosingDay) &&
    rawClosingDay >= 0 &&
    rawClosingDay <= 28
  ) {
    cycleClosingDay = rawClosingDay;
  } else if (rawClosingDay !== undefined) {
    repairedCount += 1;
    issues.push({
      kind: 'settings',
      reason: 'Dia de fechamento fora do intervalo 0..28 ajustado para 0.',
    });
  }

  const p = candidate.profile;
  let resolvedProfile: BudgetProfile;
  if (!p || typeof p !== 'object' || Array.isArray(p)) {
    repairedCount += 1;
    issues.push({
      kind: 'settings',
      reason: 'Perfil ausente ou inválido; valores padrão da conta foram restaurados.',
    });
    resolvedProfile = fallback.profile;
  } else {
    const noteProfileRepair = (field: string) => {
      repairedCount += 1;
      issues.push({
        kind: 'settings',
        reason: `Campo de perfil "${field}" inválido ajustado para valor padrão seguro.`,
      });
    };

    const validName =
      typeof p.name === 'string' && p.name.trim().length >= 2
        ? p.name.trim()
        : (noteProfileRepair('name'), fallback.profile.name);
    const validRole =
      typeof p.roleLabel === 'string' && p.roleLabel.trim()
        ? p.roleLabel.trim()
        : (p.roleLabel !== undefined && noteProfileRepair('roleLabel'), fallback.profile.roleLabel);
    const validNetIncome =
      typeof p.monthlyNetIncomeCents === 'number' &&
      Number.isInteger(p.monthlyNetIncomeCents) &&
      p.monthlyNetIncomeCents >= 0
        ? p.monthlyNetIncomeCents
        : (p.monthlyNetIncomeCents !== undefined && noteProfileRepair('monthlyNetIncomeCents'),
          fallback.profile.monthlyNetIncomeCents);
    const validFixed =
      typeof p.monthlyFixedExpensesCents === 'number' &&
      Number.isInteger(p.monthlyFixedExpensesCents) &&
      p.monthlyFixedExpensesCents >= 0
        ? p.monthlyFixedExpensesCents
        : (p.monthlyFixedExpensesCents !== undefined && noteProfileRepair('monthlyFixedExpensesCents'),
          fallback.profile.monthlyFixedExpensesCents);
    const validReserveGoal =
      typeof p.monthlyReserveGoalCents === 'number' &&
      Number.isInteger(p.monthlyReserveGoalCents) &&
      p.monthlyReserveGoalCents >= 0
        ? p.monthlyReserveGoalCents
        : (p.monthlyReserveGoalCents !== undefined && noteProfileRepair('monthlyReserveGoalCents'),
          fallback.profile.monthlyReserveGoalCents);
    const validEmergencyTarget =
      typeof p.emergencyReserveTargetCents === 'number' &&
      Number.isInteger(p.emergencyReserveTargetCents) &&
      p.emergencyReserveTargetCents > 0
        ? p.emergencyReserveTargetCents
        : (p.emergencyReserveTargetCents !== undefined && noteProfileRepair('emergencyReserveTargetCents'),
          fallback.profile.emergencyReserveTargetCents);
    const validPlan =
      p.plan === 'premium' || p.plan === 'free'
        ? p.plan
        : (p.plan !== undefined && noteProfileRepair('plan'), 'free');
    const validAlerts =
      typeof p.proactiveAlerts === 'boolean'
        ? p.proactiveAlerts
        : (p.proactiveAlerts !== undefined && noteProfileRepair('proactiveAlerts'),
          fallback.profile.proactiveAlerts);
    const validBiometric =
      typeof p.biometricLock === 'boolean'
        ? p.biometricLock
        : (p.biometricLock !== undefined && noteProfileRepair('biometricLock'),
          fallback.profile.biometricLock);
    const validLevel =
      typeof p.level === 'number' && Number.isInteger(p.level) && p.level >= 1
        ? p.level
        : (p.level !== undefined && noteProfileRepair('level'), fallback.profile.level);

    resolvedProfile = {
      name: validName,
      roleLabel: validRole,
      email: options?.emailOverride ?? account?.email ?? p.email ?? fallback.profile.email,
      monthlyNetIncomeCents: validNetIncome,
      monthlyFixedExpensesCents: validFixed,
      monthlyReserveGoalCents: validReserveGoal,
      emergencyReserveTargetCents: validEmergencyTarget,
      plan: validPlan,
      proactiveAlerts: validAlerts,
      biometricLock: validBiometric,
      level: validLevel,
    };
  }

  const workspace: WorkspaceState = {
    version: CURRENT_WORKSPACE_VERSION,
    isDemoData: Boolean(candidate.isDemoData),
    transactions: validTransactions,
    recurringRules: validRules,
    skippedOccurrenceKeys: validSkipped,
    categories: validCategories,
    reserveMovements: validReserve,
    goals: validGoals,
    goalAllocations: validAllocations,
    ...(candidate.reconciliationQuarantine !== undefined || validQuarantine.length > 0
      ? { reconciliationQuarantine: validQuarantine }
      : {}),
    profile: resolvedProfile,
    settings: { cycleClosingDay },
  };

  return {
    ok: true,
    workspace,
    report: {
      hadCorruption: false,
      hadPartialRecovery: rejectedCount > 0 || repairedCount > 0,
      migratedFromVersion,
      rejectedCount,
      repairedCount,
      issues,
      rawSnapshotPreserved: false,
    },
  };
}

/**
 * Valida estritamente um arquivo JSON de backup exportado pelo Teto Finance antes de restaurá-lo.
 * Aceita versões 1, 2 e 3, verifica IDs duplicados e referências órfãs, e mantém isolamento da conta ativa.
 */
export function validateAndParseBackupJson(
  rawJsonText: string,
  activeProfile: BudgetProfile
): BackupValidationResult | BackupValidationError {
  if (!rawJsonText || typeof rawJsonText !== 'string' || !rawJsonText.trim()) {
    return { ok: false, error: 'O arquivo de backup está vazio.' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJsonText);
  } catch {
    return { ok: false, error: 'Arquivo JSON inválido ou corrompido.' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'Estrutura de backup incompatível com o Teto Finance.' };
  }

  const candidate = parsed as Partial<WorkspaceState>;

  if (!Array.isArray(candidate.transactions)) {
    return { ok: false, error: 'Backup inválido: lista de movimentações ausente.' };
  }
  if (!Array.isArray(candidate.categories) || candidate.categories.length === 0) {
    return { ok: false, error: 'Backup inválido: lista de categorias ausente.' };
  }

  const catIds = new Set<string>();
  for (let i = 0; i < candidate.categories.length; i++) {
    const cat = candidate.categories[i];
    if (!isValidCategory(cat)) {
      return { ok: false, error: `Backup rejeitado: categoria #${i + 1} inválida.` };
    }
    if (catIds.has(cat.id)) {
      return { ok: false, error: `Backup rejeitado: ID de categoria duplicado (${cat.id}).` };
    }
    catIds.add(cat.id);
  }

  const txIds = new Set<string>();
  for (let i = 0; i < candidate.transactions.length; i++) {
    const tx = candidate.transactions[i];
    if (!isValidTransaction(tx)) {
      return {
        ok: false,
        error: `Backup rejeitado: lançamento #${i + 1} possui campos inválidos ou valor não positivo.`,
      };
    }
    if (txIds.has(tx.id)) {
      return { ok: false, error: `Backup rejeitado: lançamento duplicado (${tx.id}).` };
    }
    if (tx.occurredAt !== undefined && !isValidOccurredAt(tx.occurredAt)) {
      return {
        ok: false,
        error: `Backup rejeitado: lançamento #${i + 1} possui horário (occurredAt) inválido.`,
      };
    }
    if (!catIds.has(tx.categoryId)) {
      return {
        ok: false,
        error: `Backup rejeitado: lançamento #${i + 1} referencia categoria inexistente (${tx.categoryId}).`,
      };
    }
    txIds.add(tx.id);
  }

  const rawRules = candidate.recurringRules ?? [];
  if (!Array.isArray(rawRules)) {
    return { ok: false, error: 'Backup rejeitado: lista de regras recorrentes inválida.' };
  }
  const ruleIds = new Set<string>();
  for (let i = 0; i < rawRules.length; i++) {
    const rule = rawRules[i];
    if (!isValidRecurringRule(rule)) {
      return { ok: false, error: `Backup rejeitado: regra recorrente #${i + 1} inválida.` };
    }
    if (ruleIds.has(rule.id)) {
      return { ok: false, error: `Backup rejeitado: regra recorrente duplicada (${rule.id}).` };
    }
    if (!catIds.has(rule.categoryId)) {
      return {
        ok: false,
        error: `Backup rejeitado: regra recorrente #${i + 1} referencia categoria inexistente (${rule.categoryId}).`,
      };
    }
    ruleIds.add(rule.id);
  }

  const rawGoals = candidate.goals ?? [];
  if (!Array.isArray(rawGoals)) {
    return { ok: false, error: 'Backup rejeitado: lista de metas financeiras inválida.' };
  }
  const goalIds = new Set<string>();
  for (let i = 0; i < rawGoals.length; i++) {
    const goal = rawGoals[i];
    if (!isValidGoal(goal)) {
      return { ok: false, error: `Backup rejeitado: meta #${i + 1} inválida.` };
    }
    if (goalIds.has(goal.id)) {
      return { ok: false, error: `Backup rejeitado: meta duplicada (${goal.id}).` };
    }
    goalIds.add(goal.id);
  }

  const rawReserve = candidate.reserveMovements ?? [];
  if (!Array.isArray(rawReserve)) {
    return { ok: false, error: 'Backup rejeitado: lista de movimentações da reserva inválida.' };
  }
  const reserveIds = new Set<string>();
  for (let i = 0; i < rawReserve.length; i++) {
    const mov = rawReserve[i];
    if (!isValidReserveMovement(mov)) {
      return { ok: false, error: `Backup rejeitado: movimentação da reserva #${i + 1} inválida.` };
    }
    if (reserveIds.has(mov.id)) {
      return {
        ok: false,
        error: `Backup rejeitado: movimentação da reserva duplicada (${mov.id}).`,
      };
    }
    if (mov.occurredAt !== undefined && !isValidOccurredAt(mov.occurredAt)) {
      return {
        ok: false,
        error: `Backup rejeitado: movimentação da reserva #${i + 1} possui horário inválido.`,
      };
    }
    if (mov.goalId && !goalIds.has(mov.goalId)) {
      return {
        ok: false,
        error: `Backup rejeitado: movimentação da reserva #${i + 1} referencia meta inexistente (${mov.goalId}).`,
      };
    }
    reserveIds.add(mov.id);
  }

  const rawAllocations = candidate.goalAllocations ?? [];
  if (candidate.goalAllocations !== undefined && !Array.isArray(candidate.goalAllocations)) {
    return { ok: false, error: 'Backup rejeitado: alocações de metas malformadas.' };
  }
  const allocIds = new Set<string>();
  for (let i = 0; i < rawAllocations.length; i++) {
    const alloc = rawAllocations[i];
    if (!isValidGoalAllocation(alloc)) {
      return { ok: false, error: `Backup rejeitado: alocação de meta #${i + 1} inválida.` };
    }
    if (allocIds.has(alloc.id)) {
      return { ok: false, error: `Backup rejeitado: alocação duplicada (${alloc.id}).` };
    }
    if (!goalIds.has(alloc.goalId)) {
      return {
        ok: false,
        error: `Backup rejeitado: alocação #${i + 1} referencia meta inexistente (${alloc.goalId}).`,
      };
    }
    allocIds.add(alloc.id);
  }

  const rawQuarantine = candidate.reconciliationQuarantine ?? [];
  if (
    candidate.reconciliationQuarantine !== undefined &&
    !Array.isArray(candidate.reconciliationQuarantine)
  ) {
    return { ok: false, error: 'Backup rejeitado: lista de quarentena de auditoria malformada.' };
  }
  const quarantineIds = new Set<string>();
  for (let i = 0; i < rawQuarantine.length; i++) {
    const entry = rawQuarantine[i];
    if (!isValidQuarantineEntry(entry)) {
      return { ok: false, error: `Backup rejeitado: registro de quarentena #${i + 1} inválido.` };
    }
    if (quarantineIds.has(entry.id)) {
      return { ok: false, error: `Backup rejeitado: registro de quarentena duplicado (${entry.id}).` };
    }
    quarantineIds.add(entry.id);
  }

  const rawSkipped = candidate.skippedOccurrenceKeys ?? [];
  if (!Array.isArray(rawSkipped) || !rawSkipped.every((k) => typeof k === 'string')) {
    return { ok: false, error: 'Backup rejeitado: lista de ocorrências ignoradas inválida.' };
  }

  const closingDay = candidate.settings?.cycleClosingDay ?? 0;
  if (!Number.isInteger(closingDay) || closingDay < 0 || closingDay > 28) {
    return { ok: false, error: 'Backup rejeitado: dia de fechamento do ciclo deve estar entre 0 e 28.' };
  }

  const inspected = inspectAndRecoverWorkspace(parsed, undefined, {
    emailOverride: activeProfile.email,
  });
  if (!inspected.ok) {
    return { ok: false, error: inspected.error };
  }

  const workspace: WorkspaceState = {
    ...inspected.workspace,
    isDemoData: false,
    profile: {
      ...inspected.workspace.profile,
      email: activeProfile.email,
    },
  };

  return {
    ok: true,
    workspace,
    summary: {
      transactionsCount: workspace.transactions.length,
      recurringRulesCount: workspace.recurringRules.length,
      reserveMovementsCount: workspace.reserveMovements.length,
      goalsCount: workspace.goals.length,
      categoriesCount: workspace.categories.length,
    },
  };
}

/**
 * Permite recuperação parcial explícita de um backup JSON quando a validação estrita falha
 * por alguns registros corrompidos, preservando todos os dados válidos e relatando os descartes.
 */
export function recoverPartialBackupJson(
  rawJsonText: string,
  activeProfile: BudgetProfile
):
  | { ok: true; workspace: WorkspaceState; report: RecoveryReport }
  | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJsonText);
  } catch {
    return { ok: false, error: 'Arquivo JSON inválido ou corrompido.' };
  }
  const res = inspectAndRecoverWorkspace(parsed, undefined, {
    emailOverride: activeProfile.email,
  });
  if (!res.ok) return res;
  return {
    ok: true,
    workspace: { ...res.workspace, isDemoData: false },
    report: res.report,
  };
}

function migrateLegacyAccountIfNeeded(rawAcc: Record<string, unknown>): LocalAccount | null {
  if (typeof rawAcc.id !== 'string' || typeof rawAcc.email !== 'string' || typeof rawAcc.name !== 'string') {
    return null;
  }

  // Se for conta demo padrão, garante uso dos hashes canônicos sem senha em texto puro
  const demoMatch = DEMO_ACCOUNTS.find((d) => d.id === rawAcc.id);
  if (demoMatch) {
    return { ...demoMatch };
  }

  if (typeof rawAcc.passwordHash === 'string' && typeof rawAcc.passwordSalt === 'string') {
    return {
      id: rawAcc.id,
      name: rawAcc.name,
      email: rawAcc.email,
      passwordHash: rawAcc.passwordHash,
      passwordSalt: rawAcc.passwordSalt,
      roleLabel: typeof rawAcc.roleLabel === 'string' ? rawAcc.roleLabel : 'Orçamento Pessoal',
      isDemo: Boolean(rawAcc.isDemo),
    };
  }

  // Migra contas legadas que ainda possuíam campo "password" em texto puro
  if (typeof rawAcc.password === 'string' && rawAcc.password.length > 0) {
    const salt = generateSalt();
    const hash = sha256HexSync(`${salt}:${rawAcc.password}`);
    return {
      id: rawAcc.id,
      name: rawAcc.name,
      email: rawAcc.email,
      passwordSalt: salt,
      passwordHash: hash,
      roleLabel: typeof rawAcc.roleLabel === 'string' ? rawAcc.roleLabel : 'Orçamento Pessoal',
      isDemo: Boolean(rawAcc.isDemo),
    };
  }

  return null;
}

export function loadAccounts(): LocalAccount[] {
  try {
    const raw = window.localStorage.getItem(ACCOUNTS_KEY);
    if (!raw) {
      window.localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(DEMO_ACCOUNTS));
      return DEMO_ACCOUNTS.map((a) => ({ ...a }));
    }
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) {
      window.localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(DEMO_ACCOUNTS));
      return DEMO_ACCOUNTS.map((a) => ({ ...a }));
    }

    let migratedAny = false;
    const cleaned: LocalAccount[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') {
        migratedAny = true;
        continue;
      }
      const rawObj = item as Record<string, unknown>;
      if ('password' in rawObj) migratedAny = true;
      const migrated = migrateLegacyAccountIfNeeded(rawObj);
      if (migrated) cleaned.push(migrated);
      else migratedAny = true;
    }

    if (cleaned.length === 0) {
      window.localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(DEMO_ACCOUNTS));
      return DEMO_ACCOUNTS.map((a) => ({ ...a }));
    }

    if (migratedAny) {
      window.localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(cleaned));
    }

    return cleaned;
  } catch {
    return DEMO_ACCOUNTS.map((a) => ({ ...a }));
  }
}

export function toPublicAccountSummary(account: LocalAccount): PublicAccountSummary {
  return {
    id: account.id,
    name: account.name,
    email: account.email,
    roleLabel: account.roleLabel,
    isDemo: account.isDemo,
  };
}

export function loadPublicAccounts(): PublicAccountSummary[] {
  return loadAccounts().map(toPublicAccountSummary);
}

export function saveAccounts(accounts: LocalAccount[]): StorageWriteResult {
  try {
    window.localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(accounts));
    return { ok: true };
  } catch (error) {
    console.error('Erro ao salvar contas locais:', error);
    return {
      ok: false,
      error: 'Não foi possível gravar a lista de contas no armazenamento local do navegador.',
    };
  }
}

export function loadSession(): AppSession | null {
  try {
    const raw = window.localStorage.getItem(SESSION_KEY) ?? window.sessionStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AppSession>;
    if (!parsed || typeof parsed.accountId !== 'string') return null;
    return {
      accountId: parsed.accountId,
      rememberMe: Boolean(parsed.rememberMe),
      authenticatedAt: parsed.authenticatedAt ?? new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export function saveSession(session: AppSession): StorageWriteResult {
  try {
    if (session.rememberMe) {
      window.localStorage.setItem(SESSION_KEY, JSON.stringify(session));
      window.sessionStorage.removeItem(SESSION_KEY);
    } else {
      window.sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
      window.localStorage.removeItem(SESSION_KEY);
    }
    return { ok: true };
  } catch (error) {
    console.error('Erro ao salvar sessão:', error);
    return {
      ok: false,
      error: 'Falha ao persistir a sessão no navegador.',
    };
  }
}

export function clearSession(): void {
  try {
    window.localStorage.removeItem(SESSION_KEY);
    window.sessionStorage.removeItem(SESSION_KEY);
  } catch {
    // ignore
  }
}

export async function authenticateLocalAccount(
  emailInput: string,
  passwordInput: string
): Promise<{ ok: true; account: PublicAccountSummary } | { ok: false; error: string }> {
  const email = emailInput.trim().toLowerCase();
  if (!email) {
    return { ok: false, error: 'Informe seu e-mail para entrar.' };
  }
  if (!passwordInput) {
    return { ok: false, error: 'Informe sua senha de acesso.' };
  }

  const accounts = loadAccounts();
  const found = accounts.find((a) => a.email.toLowerCase() === email);
  if (!found) {
    return {
      ok: false,
      error: 'Conta não encontrada neste navegador. Use um perfil demo ou crie uma conta local.',
    };
  }

  const computedHash = await hashPasswordWithSalt(passwordInput, found.passwordSalt);
  if (computedHash !== found.passwordHash) {
    return { ok: false, error: 'Senha incorreta para esta conta.' };
  }

  return { ok: true, account: toPublicAccountSummary(found) };
}

export async function registerLocalAccount(input: {
  name: string;
  email: string;
  password: string;
}): Promise<
  | { ok: true; account: PublicAccountSummary; workspace: WorkspaceState }
  | { ok: false; error: string }
> {
  const name = input.name.trim();
  const email = input.email.trim().toLowerCase();
  const password = input.password;

  if (name.length < 2) {
    return { ok: false, error: 'Informe seu nome completo.' };
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return { ok: false, error: 'Informe um e-mail válido.' };
  }
  const strength = validatePasswordStrength(password);
  if (!strength.ok) {
    return { ok: false, error: strength.error };
  }

  const accounts = loadAccounts();
  if (accounts.some((a) => a.email.toLowerCase() === email)) {
    return { ok: false, error: 'Já existe uma conta cadastrada com este e-mail neste navegador.' };
  }

  const passwordSalt = generateSalt();
  const passwordHash = await hashPasswordWithSalt(password, passwordSalt);

  const newAccount: LocalAccount = {
    id: `acc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    name,
    email,
    passwordSalt,
    passwordHash,
    roleLabel: 'Orçamento Pessoal',
    isDemo: false,
  };

  const accountsWrite = saveAccounts([...accounts, newAccount]);
  if (!accountsWrite.ok) {
    return { ok: false, error: accountsWrite.error ?? 'Erro ao salvar nova conta.' };
  }

  const workspace = createEmptyWorkspace({ name, email, roleLabel: 'Orçamento Pessoal' });
  const wsWrite = financialRepository.saveForAccount(newAccount.id, workspace);
  if (!wsWrite.ok) {
    return { ok: false, error: wsWrite.error ?? 'Erro ao inicializar dados da conta.' };
  }

  return { ok: true, account: toPublicAccountSummary(newAccount), workspace };
}

export function getPreservedCorruptedSnapshot(accountId: string): string | null {
  try {
    const key = `${WORKSPACE_PREFIX}${accountId}`;
    return (
      window.localStorage.getItem(`${key}_corrupted_backup`) ??
      window.localStorage.getItem(`${key}_recovery_snapshot`)
    );
  } catch {
    return null;
  }
}

export class LocalStorageRepository {
  /**
   * Carrega o workspace da conta com diagnóstico explícito.
   * Nunca sobrescreve dados brutos potencialmente recuperáveis em caso de corrupção ou recuperação parcial.
   */
  loadForAccountSafe(accountId: string): StorageLoadResult {
    const key = `${WORKSPACE_PREFIX}${accountId}`;
    const accounts = loadAccounts();
    const account = accounts.find((a) => a.id === accountId);

    try {
      const raw = window.localStorage.getItem(key);
      if (!raw) {
        const seeded = getFallbackWorkspace(account);
        const saveRes = this.saveForAccount(accountId, seeded);
        return {
          ok: saveRes.ok,
          workspace: seeded,
          error: saveRes.error,
        };
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        const snapshotKey = `${key}_corrupted_backup`;
        let snapshotSaved = false;
        try {
          window.localStorage.setItem(snapshotKey, raw);
          snapshotSaved = true;
        } catch {
          snapshotSaved = false;
        }
        const fallback = getFallbackWorkspace(account);
        return {
          ok: false,
          workspace: fallback,
          error:
            'Os dados salvos desta conta não puderam ser lidos (JSON inválido). Os dados brutos originais foram preservados localmente sem sobrescrita automática.',
          recoveryReport: {
            hadCorruption: true,
            hadPartialRecovery: false,
            rejectedCount: 1,
            repairedCount: 0,
            issues: [
              {
                kind: 'schema',
                reason: 'Falha ao interpretar JSON salvo no navegador.',
              },
            ],
            rawSnapshotPreserved: snapshotSaved,
            rawSnapshotKey: snapshotSaved ? snapshotKey : undefined,
          },
        };
      }

      const inspected = inspectAndRecoverWorkspace(parsed, account);
      if (!inspected.ok) {
        const snapshotKey = `${key}_corrupted_backup`;
        let snapshotSaved = false;
        try {
          window.localStorage.setItem(snapshotKey, raw);
          snapshotSaved = true;
        } catch {
          snapshotSaved = false;
        }
        const fallback = getFallbackWorkspace(account);
        return {
          ok: false,
          workspace: fallback,
          error: `${inspected.error} Os dados brutos originais foram preservados localmente para recuperação manual.`,
          recoveryReport: {
            hadCorruption: true,
            hadPartialRecovery: false,
            rejectedCount: 1,
            repairedCount: 0,
            issues: [{ kind: 'schema', reason: inspected.error }],
            rawSnapshotPreserved: snapshotSaved,
            rawSnapshotKey: snapshotSaved ? snapshotKey : undefined,
          },
        };
      }

      if (inspected.report.hadPartialRecovery) {
        const snapshotKey = `${key}_recovery_snapshot`;
        let snapshotSaved = false;
        try {
          window.localStorage.setItem(snapshotKey, raw);
          snapshotSaved = true;
        } catch {
          snapshotSaved = false;
        }
        return {
          ok: false,
          workspace: inspected.workspace,
          error: `Recuperação parcial aplicada: ${inspected.report.rejectedCount} item(ns) inválido(s) ignorado(s) e ${inspected.report.repairedCount} ajustado(s). Os dados brutos originais permaneceram preservados.`,
          recoveryReport: {
            ...inspected.report,
            rawSnapshotPreserved: snapshotSaved,
            rawSnapshotKey: snapshotSaved ? snapshotKey : undefined,
          },
        };
      }

      return {
        ok: true,
        workspace: inspected.workspace,
        recoveryReport: inspected.report,
      };
    } catch {
      const fallback = getFallbackWorkspace(account);
      return {
        ok: false,
        workspace: fallback,
        error: 'Não foi possível acessar o armazenamento local desta conta.',
      };
    }
  }

  loadForAccount(accountId: string): WorkspaceState {
    return this.loadForAccountSafe(accountId).workspace;
  }

  saveForAccount(accountId: string, state: WorkspaceState): StorageWriteResult {
    const key = `${WORKSPACE_PREFIX}${accountId}`;
    try {
      window.localStorage.setItem(key, JSON.stringify(state));
      return { ok: true };
    } catch (error) {
      console.error('Erro ao salvar dados no armazenamento local:', error);
      return {
        ok: false,
        error:
          'Falha ao salvar alterações no armazenamento local (espaço cheio ou bloqueado). Exporte um backup JSON para não perder dados.',
      };
    }
  }

  resetToDemoForAccount(accountId: string): StorageWriteResult & { workspace: WorkspaceState } {
    const demo = createDemoWorkspaceForAccount(accountId);
    const saveRes = this.saveForAccount(accountId, demo);
    return { ...saveRes, workspace: demo };
  }

  resetToEmptyForAccount(
    accountId: string,
    existingProfile?: WorkspaceState['profile']
  ): StorageWriteResult & { workspace: WorkspaceState } {
    const empty = createEmptyWorkspace(
      existingProfile
        ? {
            name: existingProfile.name,
            email: existingProfile.email,
            roleLabel: existingProfile.roleLabel,
          }
        : undefined
    );
    if (existingProfile) {
      empty.profile.plan = existingProfile.plan;
      empty.profile.proactiveAlerts = existingProfile.proactiveAlerts;
      empty.profile.biometricLock = existingProfile.biometricLock;
    }
    const saveRes = this.saveForAccount(accountId, empty);
    return { ...saveRes, workspace: empty };
  }
}

export const financialRepository = new LocalStorageRepository();

export interface LegacyLocalWorkspaceCandidate {
  sourceKey: string;
  accountId: string;
  accountName: string;
  accountEmail: string;
  workspace: WorkspaceState;
}

const MIGRATION_MARKER_PREFIX = 'teto_migrated_marker_v1_';

export function collectLegacyLocalWorkspacesForMigration(): LegacyLocalWorkspaceCandidate[] {
  if (typeof window === 'undefined' || !window.localStorage) return [];
  const results: LegacyLocalWorkspaceCandidate[] = [];

  try {
    const accountsRaw = window.localStorage.getItem(ACCOUNTS_KEY);
    const localAccounts: LocalAccount[] = accountsRaw ? JSON.parse(accountsRaw) : [];
    const accountMap = new Map<string, LocalAccount>(
      Array.isArray(localAccounts)
        ? localAccounts.filter((a) => a && typeof a.id === 'string').map((a) => [a.id, a])
        : []
    );

    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i);
      if (!key || !key.startsWith(WORKSPACE_PREFIX)) continue;
      if (key.endsWith('_corrupted_backup') || key.endsWith('_recovery_snapshot')) continue;
      if (window.localStorage.getItem(`${MIGRATION_MARKER_PREFIX}${key}`)) continue;

      const raw = window.localStorage.getItem(key);
      if (!raw) continue;

      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }

      const accountId = key.slice(WORKSPACE_PREFIX.length);
      const account = accountMap.get(accountId);
      const inspected = inspectAndRecoverWorkspace(parsed, account);
      if (!inspected.ok) continue;

      const ws = inspected.workspace;
      const hasMeaningfulData =
        ws.transactions.length > 0 || ws.reserveMovements.length > 0 || ws.goals.length > 0;
      if (!hasMeaningfulData || ws.isDemoData) continue;

      results.push({
        sourceKey: key,
        accountId,
        accountName: account?.name ?? ws.profile.name,
        accountEmail: account?.email ?? ws.profile.email,
        workspace: ws,
      });
    }
  } catch {
    return [];
  }

  return results;
}

export function markLegacyLocalWorkspaceMigrated(sourceKey: string): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(`${MIGRATION_MARKER_PREFIX}${sourceKey}`, new Date().toISOString());
    }
  } catch {
    // ignore
  }
}

