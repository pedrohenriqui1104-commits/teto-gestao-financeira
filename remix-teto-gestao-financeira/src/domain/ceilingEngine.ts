import {
  addDaysISO,
  addMonthsISO,
  centsToBRL,
  diffDaysInclusive,
  extractComparableTimeKey,
  isValidISODate,
} from './formatters.ts';
import {
  extractMonetaryMentions,
  interpretAssistantPrompt,
  validateGeminiSimulationResponse,
} from './promptInterpreter.ts';
import type {
  AssistantAnalysis,
  Category,
  CategorySummary,
  CeilingCalculationStep,
  CeilingExplanation,
  DailyCeilingResult,
  DailyEvolutionPoint,
  ExpenseBudgetKind,
  FinancialRiskItem,
  GoalAllocation,
  MicrospendingRadarData,
  RecurrenceFrequency,
  ReserveMovement,
  Transaction,
  TransactionType,
  UpcomingCommitmentItem,
  WeeklyConsumptionRow,
  WorkspaceState,
} from './types.ts';

export const MAX_INSTALLMENTS = 48;

/**
 * Regra obrigatória do Teto:
 * Truncar o resultado em duas casas decimais (centavos inteiros), nunca arredondar.
 * Se saldo disponível <= 0 ou dias <= 0, retornar 0 (R$ 0,00).
 */
export function truncateCentsPerDay(availableCents: number, remainingDays: number): number {
  if (!Number.isFinite(availableCents) || !Number.isFinite(remainingDays)) return 0;
  if (availableCents <= 0 || remainingDays <= 0) return 0;
  return Math.trunc(availableCents / remainingDays);
}

function advanceByFrequency(isoDate: string, frequency: RecurrenceFrequency, step: number): string {
  switch (frequency) {
    case 'semanal':
      return addDaysISO(isoDate, step * 7);
    case 'quinzenal':
      return addDaysISO(isoDate, step * 14);
    case 'mensal':
      return addMonthsISO(isoDate, step);
    case 'anual':
      return addMonthsISO(isoDate, step * 12);
  }
}

export function expandTransactionsThroughDate(
  state: WorkspaceState,
  rangeEnd: string,
  rangeStart = '1900-01-01'
): Transaction[] {
  const materializedKeys = new Set<string>();
  for (const tx of state.transactions) {
    if (tx.occurrenceKey) {
      materializedKeys.add(tx.occurrenceKey);
    }
  }
  const skippedKeys = new Set(state.skippedOccurrenceKeys || []);

  const virtualTransactions: Transaction[] = [];

  for (const rule of state.recurringRules) {
    if (!rule.active) continue;
    if (!isValidISODate(rule.startDate)) continue;
    if (!Number.isInteger(rule.amountCents) || rule.amountCents <= 0) continue;
    const effectiveEnd = rule.endDate && rule.endDate < rangeEnd ? rule.endDate : rangeEnd;
    if (rule.startDate > effectiveEnd) continue;

    let step = 0;
    while (step < 1200) {
      const occurrenceDate = advanceByFrequency(rule.startDate, rule.frequency, step);
      if (occurrenceDate > effectiveEnd) break;

      if (occurrenceDate >= rangeStart) {
        const occurrenceKey = `${rule.id}::${occurrenceDate}`;
        if (!materializedKeys.has(occurrenceKey) && !skippedKeys.has(occurrenceKey)) {
          virtualTransactions.push({
            id: `virtual_${rule.id}_${occurrenceDate}`,
            type: rule.type,
            description: rule.description,
            amountCents: rule.amountCents,
            date: occurrenceDate,
            categoryId: rule.categoryId,
            status: rule.defaultStatus,
            budgetKind: rule.budgetKind ?? (rule.type === 'despesa' ? 'fixo' : undefined),
            paymentMethodLabel: 'Recorrente',
            recurrenceRuleId: rule.id,
            occurrenceKey,
            isVirtualRecurring: true,
            createdAt: rule.createdAt,
          });
        }
      }
      step += 1;
    }
  }

  return [...state.transactions, ...virtualTransactions];
}

function compareSameDayItems(
  a: { date: string; occurredAt?: string; amountCents: number; description: string },
  b: { date: string; occurredAt?: string; amountCents: number; description: string }
): number {
  if (a.date !== b.date) {
    return b.date.localeCompare(a.date);
  }
  const timeA = extractComparableTimeKey(a.occurredAt);
  const timeB = extractComparableTimeKey(b.occurredAt);
  if (timeA && timeB && timeA !== timeB) {
    return timeB.localeCompare(timeA);
  }
  if (a.amountCents !== b.amountCents) {
    return b.amountCents - a.amountCents;
  }
  return a.description.localeCompare(b.description, 'pt-BR', { sensitivity: 'base' });
}

/**
 * Ordenação canônica exigida pelas regras de negócio:
 * 1) Data (mais recente / próxima primeiro)
 * 2) Horário real confiável no mesmo dia (`occurredAt`, quando ambos possuem; nunca usa `createdAt`)
 * 3) Valor (maior para menor)
 * 4) Ordem alfabética (A -> Z em pt-BR)
 */
export function sortTransactions(transactions: Transaction[]): Transaction[] {
  return [...transactions].sort(compareSameDayItems);
}

export function sortReserveMovements(movements: ReserveMovement[]): ReserveMovement[] {
  return [...movements].sort(compareSameDayItems);
}

export interface SameDayOrderingDiagnostic {
  hasAmbiguity: boolean;
  ambiguousDates: string[];
}

/**
 * Sinaliza datas que possuem múltiplas movimentações sem horário confiável (`occurredAt`),
 * evitando inventar sequência cronológica intradia.
 */
export function analyzeSameDayOrdering(
  items: Array<{ date: string; occurredAt?: string }>
): SameDayOrderingDiagnostic {
  const byDate = new Map<string, Array<{ occurredAt?: string }>>();
  for (const item of items) {
    const list = byDate.get(item.date);
    if (list) list.push(item);
    else byDate.set(item.date, [item]);
  }
  const ambiguousDates: string[] = [];
  for (const [date, list] of byDate.entries()) {
    if (list.length < 2) continue;
    const times = list.map((it) => extractComparableTimeKey(it.occurredAt));
    const missingAny = times.some((t) => t === null);
    if (missingAny) {
      ambiguousDates.push(date);
    }
  }
  ambiguousDates.sort((a, b) => b.localeCompare(a));
  return {
    hasAmbiguity: ambiguousDates.length > 0,
    ambiguousDates,
  };
}

function getEffectiveSignedCashImpact(tx: Transaction): number {
  if (tx.status === 'cancelado') return 0;
  return tx.type === 'receita' ? tx.amountCents : -tx.amountCents;
}

export function calculateReserveBalanceCents(reserveMovements: ReserveMovement[], upToDate?: string): number {
  let balance = 0;
  for (const mov of reserveMovements) {
    if (mov.status === 'cancelado' || mov.isReversal) continue;
    if (upToDate && mov.date > upToDate) continue;
    if (!Number.isInteger(mov.amountCents) || mov.amountCents <= 0) continue;
    if (mov.type === 'aporte') {
      balance += mov.amountCents;
    } else {
      balance -= mov.amountCents;
    }
  }
  return balance;
}

export function getGoalAllocationSignedCents(allocation: GoalAllocation): number {
  switch (allocation.type) {
    case 'aporte_reserva':
    case 'alocacao_livre':
    case 'transferencia_entrada':
    case 'ajuste_migracao':
      return allocation.amountCents;
    case 'transferencia_saida':
    case 'devolucao_reserva':
    case 'resgate':
      return -allocation.amountCents;
  }
}

export interface GoalConsistencyIssue {
  code:
    | 'OVER_ALLOCATED_RESERVE'
    | 'GOAL_LEDGER_DIVERGENCE'
    | 'GOAL_MISSING_LEDGER'
    | 'ORPHAN_GOAL_MOVEMENT'
    | 'ORPHAN_GOAL_ALLOCATION'
    | 'DUPLICATE_ALLOCATION_ID'
    | 'ARCHIVED_GOAL_WITH_BALANCE'
    | 'NEGATIVE_RESERVE';
  message: string;
  goalId?: string;
  differenceCents?: number;
}

export interface ReserveGoalConsistencyReport {
  totalReserveCents: number;
  totalAllocatedToGoalsCents: number;
  unallocatedReserveCents: number;
  isConsistent: boolean;
  issues: GoalConsistencyIssue[];
  exceededGoalIds: string[];
  completedGoalIds: string[];
}

export function analyzeReserveGoalConsistency(state: WorkspaceState): ReserveGoalConsistencyReport {
  const totalReserveCents = calculateReserveBalanceCents(state.reserveMovements);
  const activeGoals = state.goals.filter((g) => !g.isArchived);
  const totalAllocatedToGoalsCents = activeGoals.reduce((acc, g) => acc + g.savedCents, 0);
  const unallocatedReserveCents = totalReserveCents - totalAllocatedToGoalsCents;

  const issues: GoalConsistencyIssue[] = [];
  const goalMap = new Map(state.goals.map((g) => [g.id, g]));
  const allocations = state.goalAllocations ?? [];

  if (totalReserveCents < 0) {
    issues.push({
      code: 'NEGATIVE_RESERVE',
      message: `Reserva total está negativa em ${centsToBRL(totalReserveCents)}.`,
      differenceCents: totalReserveCents,
    });
  }

  if (totalAllocatedToGoalsCents > totalReserveCents) {
    const diff = totalAllocatedToGoalsCents - totalReserveCents;
    issues.push({
      code: 'OVER_ALLOCATED_RESERVE',
      message: `O total alocado nas metas (${centsToBRL(totalAllocatedToGoalsCents)}) excede o saldo da reserva (${centsToBRL(totalReserveCents)}) em ${centsToBRL(diff)}.`,
      differenceCents: diff,
    });
  }

  const seenAllocIds = new Set<string>();
  const ledgerSumByGoal = new Map<string, number>();
  const ledgerCountByGoal = new Map<string, number>();

  for (const alloc of allocations) {
    if (seenAllocIds.has(alloc.id)) {
      issues.push({
        code: 'DUPLICATE_ALLOCATION_ID',
        message: `Alocação com ID duplicado detectada (${alloc.id}).`,
        goalId: alloc.goalId,
      });
    }
    seenAllocIds.add(alloc.id);

    if (!goalMap.has(alloc.goalId)) {
      issues.push({
        code: 'ORPHAN_GOAL_ALLOCATION',
        message: `Registro de alocação "${alloc.description}" referencia uma meta inexistente (${alloc.goalId}).`,
        goalId: alloc.goalId,
      });
      continue;
    }

    ledgerSumByGoal.set(
      alloc.goalId,
      (ledgerSumByGoal.get(alloc.goalId) ?? 0) + getGoalAllocationSignedCents(alloc)
    );
    ledgerCountByGoal.set(alloc.goalId, (ledgerCountByGoal.get(alloc.goalId) ?? 0) + 1);
  }

  for (const mov of state.reserveMovements) {
    if (mov.goalId && !goalMap.has(mov.goalId)) {
      issues.push({
        code: 'ORPHAN_GOAL_MOVEMENT',
        message: `Movimentação "${mov.description}" (${centsToBRL(mov.amountCents)}) referencia uma meta removida ou inexistente (${mov.goalId}).`,
        goalId: mov.goalId,
      });
    }
  }

  for (const goal of state.goals) {
    if (goal.isArchived && goal.savedCents > 0) {
      issues.push({
        code: 'ARCHIVED_GOAL_WITH_BALANCE',
        message: `Meta arquivada "${goal.title}" ainda possui saldo alocado (${centsToBRL(goal.savedCents)}) que deve ser devolvido para a reserva livre.`,
        goalId: goal.id,
        differenceCents: goal.savedCents,
      });
    }
    const allocCount = ledgerCountByGoal.get(goal.id) ?? 0;
    const ledgerSum = ledgerSumByGoal.get(goal.id) ?? 0;
    if (allocCount === 0 && goal.savedCents > 0) {
      issues.push({
        code: 'GOAL_MISSING_LEDGER',
        message: `Meta "${goal.title}" possui saldo de ${centsToBRL(goal.savedCents)} sem histórico individual de alocações.`,
        goalId: goal.id,
        differenceCents: goal.savedCents,
      });
    } else if (allocCount > 0 && ledgerSum !== goal.savedCents) {
      const diff = goal.savedCents - ledgerSum;
      issues.push({
        code: 'GOAL_LEDGER_DIVERGENCE',
        message: `Meta "${goal.title}" apresenta divergência de ${centsToBRL(Math.abs(diff))} entre o saldo exibido (${centsToBRL(goal.savedCents)}) e seu histórico de alocações (${centsToBRL(ledgerSum)}).`,
        goalId: goal.id,
        differenceCents: diff,
      });
    }
  }

  const exceededGoalIds = activeGoals
    .filter((g) => g.savedCents > g.targetCents)
    .map((g) => g.id);
  const completedGoalIds = activeGoals
    .filter((g) => g.savedCents >= g.targetCents)
    .map((g) => g.id);

  return {
    totalReserveCents,
    totalAllocatedToGoalsCents,
    unallocatedReserveCents,
    isConsistent: issues.length === 0,
    issues,
    exceededGoalIds,
    completedGoalIds,
  };
}

export function resolveExpenseBudgetKind(tx: Transaction, categories: Category[]): ExpenseBudgetKind {
  if (tx.budgetKind) return tx.budgetKind;
  if (tx.recurrenceRuleId) return 'fixo';
  const cat = categories.find((c) => c.id === tx.categoryId);
  if (cat && ['moradia', 'assinaturas', 'educação'].includes(cat.name.toLowerCase())) {
    return 'fixo';
  }
  return 'livre';
}

/**
 * Cálculo central do Teto Gastável Diário e métricas do período financeiro.
 */
export function calculateDailyCeiling(
  state: WorkspaceState,
  periodStart: string,
  periodEnd: string,
  referenceDate: string
): DailyCeilingResult {
  const futureHorizon = addMonthsISO(periodEnd, 12);
  const allTransactions = expandTransactionsThroughDate(state, futureHorizon);

  let carryoverBeforePeriodCents = 0;
  let overduePriorExpensesCents = 0;
  let overduePriorExpensesCount = 0;
  let periodRevenuesCents = 0;
  let periodPendingRevenuesCents = 0;
  let periodExpensesCents = 0;
  let periodFixedExpensesCents = 0;
  let periodVariableExpensesCents = 0;
  let periodInstallmentExpensesCents = 0;
  let periodPaidExpensesCents = 0;
  let periodPendingExpensesCents = 0;
  let currentCashBalanceCents = 0;
  let futureCommitmentsCents = 0;
  let futureCommitmentsCount = 0;
  let todayExpensesCents = 0;
  let todayRevenuesCents = 0;

  for (const tx of allTransactions) {
    if (tx.status === 'cancelado' || tx.isReversal) continue;

    if (tx.date <= referenceDate && tx.status === 'pago') {
      currentCashBalanceCents += getEffectiveSignedCashImpact(tx);
    }

    if (tx.date === referenceDate) {
      if (tx.type === 'despesa') {
        todayExpensesCents += tx.amountCents;
      } else if (tx.status === 'pago') {
        todayRevenuesCents += tx.amountCents;
      }
    }

    if (tx.date < periodStart) {
      // Apenas movimentações confirmadas (pagas/recebidas) compõem o saldo de caixa anterior carregado.
      // Despesas pendentes vencidas antes do ciclo são rastreadas separadamente para alerta de regularização.
      if (tx.status === 'pago') {
        carryoverBeforePeriodCents += getEffectiveSignedCashImpact(tx);
      } else if (tx.type === 'despesa' && tx.status === 'pendente') {
        overduePriorExpensesCents += tx.amountCents;
        overduePriorExpensesCount += 1;
      }
    } else if (tx.date >= periodStart && tx.date <= periodEnd) {
      if (tx.type === 'receita') {
        if (tx.status === 'pago') {
          periodRevenuesCents += tx.amountCents;
        } else {
          periodPendingRevenuesCents += tx.amountCents;
        }
      } else {
        periodExpensesCents += tx.amountCents;
        if (tx.installmentGroupId) {
          periodInstallmentExpensesCents += tx.amountCents;
        }
        const kind = resolveExpenseBudgetKind(tx, state.categories);
        if (kind === 'fixo') {
          periodFixedExpensesCents += tx.amountCents;
        } else {
          periodVariableExpensesCents += tx.amountCents;
        }
        if (tx.status === 'pago') {
          periodPaidExpensesCents += tx.amountCents;
        } else {
          periodPendingExpensesCents += tx.amountCents;
        }
      }
    } else if (tx.date > periodEnd && tx.type === 'despesa') {
      if (!tx.isVirtualRecurring || tx.date <= addMonthsISO(periodEnd, 1)) {
        futureCommitmentsCents += tx.amountCents;
        futureCommitmentsCount += 1;
      }
    }
  }

  let reserveBeforePeriodNet = 0;
  let periodReserveNetCents = 0;
  let reserveUpToReferenceNet = 0;
  let todayReserveNetCents = 0;

  for (const mov of state.reserveMovements) {
    if (mov.status === 'cancelado' || mov.isReversal) continue;
    const signedReserveNet = mov.type === 'aporte' ? mov.amountCents : -mov.amountCents;
    if (mov.date <= referenceDate) {
      reserveUpToReferenceNet += signedReserveNet;
    }
    if (mov.date === referenceDate) {
      todayReserveNetCents += signedReserveNet;
    }
    if (mov.date < periodStart) {
      reserveBeforePeriodNet += signedReserveNet;
    } else if (mov.date >= periodStart && mov.date <= periodEnd) {
      periodReserveNetCents += signedReserveNet;
    }
  }

  currentCashBalanceCents -= reserveUpToReferenceNet;
  carryoverBeforePeriodCents -= reserveBeforePeriodNet;

  const availableToSpendCents =
    carryoverBeforePeriodCents +
    periodRevenuesCents -
    periodExpensesCents -
    periodReserveNetCents;

  const plannedFreeCeilingCents =
    carryoverBeforePeriodCents +
    periodRevenuesCents -
    periodFixedExpensesCents -
    periodReserveNetCents;

  const totalDaysInPeriod = diffDaysInclusive(periodStart, periodEnd);
  const isPeriodClosed = referenceDate > periodEnd;

  let remainingDays = 0;
  if (isPeriodClosed) {
    remainingDays = 0;
  } else if (referenceDate < periodStart) {
    remainingDays = totalDaysInPeriod;
  } else {
    remainingDays = diffDaysInclusive(referenceDate, periodEnd);
  }

  const dailyCeilingCents =
    remainingDays > 0 ? truncateCentsPerDay(availableToSpendCents, remainingDays) : 0;

  let previousDayCeilingCents = dailyCeilingCents;
  if (!isPeriodClosed && referenceDate > periodStart && referenceDate <= periodEnd) {
    const yesterday = addDaysISO(referenceDate, -1);
    const yesterdayRemainingDays = diffDaysInclusive(yesterday, periodEnd);
    const availableYesterdayCents =
      availableToSpendCents + todayExpensesCents - todayRevenuesCents + todayReserveNetCents;
    previousDayCeilingCents = truncateCentsPerDay(availableYesterdayCents, yesterdayRemainingDays);
  }

  const dailyCarryoverDeltaCents = dailyCeilingCents - previousDayCeilingCents;
  const isDeficit = !isPeriodClosed && availableToSpendCents <= 0;

  let healthStatus: 'saudavel' | 'atencao' | 'critico' = 'saudavel';
  if (isDeficit || dailyCeilingCents === 0) {
    healthStatus = 'critico';
  } else if (
    overduePriorExpensesCount > 0 ||
    (periodRevenuesCents + carryoverBeforePeriodCents > 0 &&
      availableToSpendCents < (periodRevenuesCents + Math.max(0, carryoverBeforePeriodCents)) * 0.15)
  ) {
    healthStatus = 'atencao';
  }

  return {
    periodStart,
    periodEnd,
    referenceDate,
    totalDaysInPeriod,
    remainingDays,
    isPeriodClosed,
    carryoverBeforePeriodCents,
    overduePriorExpensesCents,
    overduePriorExpensesCount,
    periodRevenuesCents,
    periodPendingRevenuesCents,
    periodExpensesCents,
    periodFixedExpensesCents,
    periodVariableExpensesCents,
    periodInstallmentExpensesCents,
    periodPaidExpensesCents,
    periodPendingExpensesCents,
    periodReserveNetCents,
    plannedFreeCeilingCents,
    availableToSpendCents,
    currentCashBalanceCents,
    dailyCeilingCents,
    previousDayCeilingCents,
    dailyCarryoverDeltaCents,
    todayExpensesCents,
    todayRevenuesCents,
    todayReserveNetCents,
    isDeficit,
    futureCommitmentsCents,
    futureCommitmentsCount,
    healthStatus,
  };
}

export interface InstallmentGenerationInput {
  description: string;
  totalAmountCents: number;
  installmentsCount: number;
  purchaseDate: string;
  firstDueDate: string;
  categoryId: string;
  budgetKind?: ExpenseBudgetKind;
  firstInstallmentPaid: boolean;
  notes?: string;
  existingTransactions?: Transaction[];
}

export function generateInstallments(input: InstallmentGenerationInput): Transaction[] {
  const {
    description,
    totalAmountCents,
    installmentsCount,
    purchaseDate,
    firstDueDate,
    categoryId,
    budgetKind = 'fixo',
    firstInstallmentPaid,
    notes,
    existingTransactions = [],
  } = input;

  if (!description.trim()) {
    throw new Error('Descrição da compra parcelada é obrigatória.');
  }
  if (!Number.isInteger(totalAmountCents) || totalAmountCents <= 0) {
    throw new Error('Valor total deve ser maior que zero.');
  }
  if (!Number.isInteger(installmentsCount) || installmentsCount < 2 || installmentsCount > MAX_INSTALLMENTS) {
    throw new Error(`A quantidade de parcelas deve estar entre 2 e ${MAX_INSTALLMENTS}.`);
  }
  if (!isValidISODate(purchaseDate) || !isValidISODate(firstDueDate)) {
    throw new Error('Datas da compra e do primeiro vencimento devem ser válidas.');
  }

  const groupId = `inst_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const baseParcelCents = Math.floor(totalAmountCents / installmentsCount);
  const remainderCents = totalAmountCents - baseParcelCents * installmentsCount;

  const existingKeys = new Set(
    existingTransactions
      .filter((t) => t.installmentGroupId && t.installmentNumber)
      .map((t) => `${t.installmentGroupId}::${t.installmentNumber}`)
  );

  const createdAt = new Date().toISOString();
  const result: Transaction[] = [];

  for (let i = 0; i < installmentsCount; i++) {
    const parcelNumber = i + 1;
    const key = `${groupId}::${parcelNumber}`;
    if (existingKeys.has(key)) continue;

    const amountCents = baseParcelCents + (i < remainderCents ? 1 : 0);
    const dueDate = addMonthsISO(firstDueDate, i);
    const status = parcelNumber === 1 && firstInstallmentPaid ? 'pago' : 'pendente';

    result.push({
      id: `tx_${groupId}_${parcelNumber}`,
      type: 'despesa',
      description: `${description.trim()} (${parcelNumber}/${installmentsCount})`,
      amountCents,
      date: dueDate,
      purchaseDate,
      categoryId,
      status,
      budgetKind,
      paymentMethodLabel: `Parcelado ${parcelNumber}/${installmentsCount}`,
      installmentGroupId: groupId,
      installmentNumber: parcelNumber,
      totalInstallments: installmentsCount,
      notes,
      createdAt,
    });
  }

  return result;
}

export function hasDuplicateTransaction(
  existing: Transaction[],
  candidate: {
    type: TransactionType;
    description: string;
    amountCents: number;
    date: string;
    excludeId?: string;
  }
): boolean {
  const normDesc = candidate.description.trim().toLowerCase();
  return existing.some(
    (tx) =>
      tx.id !== candidate.excludeId &&
      tx.status !== 'cancelado' &&
      !tx.isReversal &&
      tx.type === candidate.type &&
      tx.amountCents === candidate.amountCents &&
      tx.date === candidate.date &&
      tx.description.trim().toLowerCase() === normDesc
  );
}

export function createReversalPair(
  original: Transaction,
  reversalDate: string,
  reason?: string
): { updatedOriginal: Transaction; reversalEntry: Transaction } {
  if (original.reversedById || original.status === 'cancelado') {
    throw new Error('Esta movimentação já foi estornada ou cancelada.');
  }
  if (original.isReversal) {
    throw new Error('Não é possível estornar um registro de estorno.');
  }

  const reversalId = `rev_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const reversalEntry: Transaction = {
    id: reversalId,
    type: original.type === 'despesa' ? 'receita' : 'despesa',
    description: `Estorno: ${original.description}`,
    amountCents: original.amountCents,
    date: reversalDate,
    categoryId: original.categoryId,
    status: 'cancelado',
    budgetKind: original.budgetKind,
    isReversal: true,
    relatedTransactionId: original.id,
    notes: reason ? `Estorno (${reason})` : `Estorno vinculado à movimentação ${original.id}`,
    createdAt: new Date().toISOString(),
  };

  const updatedOriginal: Transaction = {
    ...original,
    status: 'cancelado',
    reversedById: reversalId,
  };

  return { updatedOriginal, reversalEntry };
}

export function calculateCategoryBreakdown(
  transactions: Transaction[],
  categories: Category[],
  typeFilter: TransactionType = 'despesa'
): CategorySummary[] {
  const catMap = new Map<string, Category>();
  for (const cat of categories) {
    catMap.set(cat.id, cat);
  }

  const totals = new Map<
    string,
    { totalCents: number; paidCents: number; pendingCents: number; count: number }
  >();

  let grandTotal = 0;

  for (const tx of transactions) {
    if (tx.status === 'cancelado' || tx.isReversal || tx.type !== typeFilter) continue;
    grandTotal += tx.amountCents;
    const prev = totals.get(tx.categoryId) ?? {
      totalCents: 0,
      paidCents: 0,
      pendingCents: 0,
      count: 0,
    };
    prev.totalCents += tx.amountCents;
    if (tx.status === 'pago') prev.paidCents += tx.amountCents;
    else prev.pendingCents += tx.amountCents;
    prev.count += 1;
    totals.set(tx.categoryId, prev);
  }

  const summaries: CategorySummary[] = [];
  for (const [categoryId, stats] of totals.entries()) {
    const cat = catMap.get(categoryId);
    summaries.push({
      categoryId,
      categoryName: cat?.name ?? 'Sem categoria',
      color: cat?.color ?? '#64748B',
      type: cat?.type ?? typeFilter,
      totalCents: stats.totalCents,
      paidCents: stats.paidCents,
      pendingCents: stats.pendingCents,
      count: stats.count,
      percentage: grandTotal > 0 ? (stats.totalCents / grandTotal) * 100 : 0,
    });
  }

  return summaries.sort((a, b) => b.totalCents - a.totalCents);
}

export function calculateDailyEvolution(
  state: WorkspaceState,
  periodStart: string,
  periodEnd: string
): DailyEvolutionPoint[] {
  const allTxs = expandTransactionsThroughDate(state, periodEnd, '1900-01-01');
  const totalDays = diffDaysInclusive(periodStart, periodEnd);

  let runningBalance = 0;
  for (const tx of allTxs) {
    if (tx.status === 'cancelado' || tx.isReversal) continue;
    if (tx.date < periodStart && tx.status === 'pago') {
      runningBalance += getEffectiveSignedCashImpact(tx);
    }
  }
  for (const mov of state.reserveMovements) {
    if (mov.status === 'cancelado' || mov.isReversal) continue;
    if (mov.date < periodStart) {
      runningBalance += mov.type === 'aporte' ? -mov.amountCents : mov.amountCents;
    }
  }

  const points: DailyEvolutionPoint[] = [];
  for (let i = 0; i < totalDays; i++) {
    const dayISO = addDaysISO(periodStart, i);
    let dayRev = 0;
    let dayExp = 0;

    for (const tx of allTxs) {
      if (tx.status === 'cancelado' || tx.isReversal || tx.date !== dayISO) continue;
      if (tx.type === 'receita') {
        if (tx.status === 'pago') dayRev += tx.amountCents;
      } else {
        dayExp += tx.amountCents;
      }
    }

    let dayReserveNet = 0;
    for (const mov of state.reserveMovements) {
      if (mov.status === 'cancelado' || mov.isReversal) continue;
      if (mov.date === dayISO) {
        dayReserveNet += mov.type === 'aporte' ? mov.amountCents : -mov.amountCents;
      }
    }

    runningBalance += dayRev - dayExp - dayReserveNet;
    const remainingFromDay = totalDays - i;
    const projectedCeilingCents = truncateCentsPerDay(runningBalance, remainingFromDay);

    const [, mm, dd] = dayISO.split('-');
    points.push({
      date: dayISO,
      label: `${dd}/${mm}`,
      revenuesCents: dayRev,
      expensesCents: dayExp,
      cumulativeBalanceCents: runningBalance,
      projectedCeilingCents,
    });
  }

  return points;
}

export function suggestCategoryForDescription(
  description: string,
  categories: Category[],
  type: TransactionType
): string | null {
  const norm = description.trim().toLowerCase();
  if (!norm) return null;

  const eligible = categories.filter((c) => c.type === type || c.type === 'ambos');
  if (eligible.length === 0) return null;

  const keywordPairs: Array<[RegExp, string[]]> = [
    [/(caf[eé]|padaria|almo[cç]o|jantar|lanche|pizza|ifood|mercado|supermercado|restaurante|delivery|a[cç]a[ií])/, ['alimentação']],
    [/(uber|99|metr[oô]|[oô]nibus|transporte|passagem|combust[ií]vel|gasolina|estacionamento)/, ['transporte']],
    [/(aluguel|condom[ií]nio|energia|luz|[aá]gua|internet|g[aá]s|moradia)/, ['moradia']],
    [/(farm[aá]cia|rem[eé]dio|consulta|m[eé]dico|exame|sa[uú]de|academia)/, ['saúde']],
    [/(curso|livro|faculdade|mensalidade|educa[cç][aã]o|udemy)/, ['educação']],
    [/(cinema|show|jogo|bar|viagem|lazer|shopping)/, ['lazer']],
    [/(netflix|spotify|assinatura|icloud|youtube|amazon|prime)/, ['assinaturas']],
    [/(sal[aá]rio|bolsa|est[aá]gio|pagamento|holerite)/, ['salário']],
    [/(freela|freelance|b[oô]nus|extra|comiss[aã]o|pix recebido)/, ['renda extra']],
  ];

  for (const [regex, catNames] of keywordPairs) {
    if (regex.test(norm)) {
      const match = eligible.find((c) => catNames.includes(c.name.toLowerCase()));
      if (match) return match.id;
    }
  }

  return null;
}

export function calculateWeeklyConsumption(
  state: WorkspaceState,
  periodStart: string,
  periodEnd: string,
  referenceDate: string,
  plannedFreeCeilingCents: number
): WeeklyConsumptionRow[] {
  const allTxs = expandTransactionsThroughDate(state, periodEnd, periodStart).filter(
    (tx) =>
      tx.status !== 'cancelado' &&
      !tx.isReversal &&
      tx.type === 'despesa' &&
      tx.date >= periodStart &&
      tx.date <= periodEnd &&
      resolveExpenseBudgetKind(tx, state.categories) === 'livre'
  );

  const totalDays = diffDaysInclusive(periodStart, periodEnd);
  const weekBuckets: Array<{ start: string; end: string; weekNumber: number }> = [];
  let cursor = 0;
  let wk = 1;
  while (cursor < totalDays && wk <= 5) {
    const start = addDaysISO(periodStart, cursor);
    const endOffset = Math.min(cursor + 6, totalDays - 1);
    const end = addDaysISO(periodStart, endOffset);
    weekBuckets.push({ weekNumber: wk, start, end });
    cursor += 7;
    wk += 1;
  }

  const weeklyTarget =
    weekBuckets.length > 0 && plannedFreeCeilingCents > 0
      ? Math.trunc(plannedFreeCeilingCents / weekBuckets.length)
      : 0;

  return weekBuckets.map((bucket) => {
    const spentCents = allTxs
      .filter((tx) => tx.date >= bucket.start && tx.date <= bucket.end)
      .reduce((acc, tx) => acc + tx.amountCents, 0);

    const [, sm, sd] = bucket.start.split('-');
    const [, em, ed] = bucket.end.split('-');
    const isCurrent = referenceDate >= bucket.start && referenceDate <= bucket.end;
    const percentage =
      weeklyTarget > 0 ? Math.min(100, Math.round((spentCents / weeklyTarget) * 100)) : spentCents > 0 ? 100 : 0;

    return {
      weekNumber: bucket.weekNumber,
      label: isCurrent
        ? `Semana ${bucket.weekNumber} (Atual)`
        : `Semana ${bucket.weekNumber} (${Number(sd)}/${sm} - ${Number(ed)}/${em})`,
      spentCents,
      targetCents: weeklyTarget,
      percentage,
      withinLimit: weeklyTarget <= 0 ? spentCents === 0 : spentCents <= weeklyTarget,
      isCurrent,
    };
  });
}

export function calculateMicrospendingRadar(
  periodTransactions: Transaction[],
  categories: Category[],
  ceiling: DailyCeilingResult
): MicrospendingRadarData {
  const variableExpenses = periodTransactions.filter(
    (tx) =>
      tx.status !== 'cancelado' &&
      !tx.isReversal &&
      tx.type === 'despesa' &&
      resolveExpenseBudgetKind(tx, categories) === 'livre'
  );

  const totalVariableCents = variableExpenses.reduce((acc, tx) => acc + tx.amountCents, 0);

  // Agrupamento real por categoria ou subgrupo
  const byCategory = new Map<string, number>();
  for (const tx of variableExpenses) {
    const catName = categories.find((c) => c.id === tx.categoryId)?.name ?? 'Outros';
    byCategory.set(catName, (byCategory.get(catName) ?? 0) + tx.amountCents);
  }

  const sorted = [...byCategory.entries()].sort((a, b) => b[1] - a[1]);
  const top3 = sorted.slice(0, 3);
  const restCents = sorted.slice(3).reduce((acc, [, val]) => acc + val, 0);

  const items = top3.map(([label, amountCents]) => ({
    label,
    amountCents,
    percentage: totalVariableCents > 0 ? Math.round((amountCents / totalVariableCents) * 100) : 0,
  }));

  if (restCents > 0) {
    items.push({
      label: 'Outros',
      amountCents: restCents,
      percentage: totalVariableCents > 0 ? Math.round((restCents / totalVariableCents) * 100) : 0,
    });
  }

  // Analisa dia da semana com maior concentração de gastos variáveis
  const weekendCount = variableExpenses.filter((tx) => {
    const [y, m, d] = tx.date.split('-').map(Number);
    const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    return dow === 5 || dow === 6 || dow === 0;
  }).length;

  const peakWindowLabel =
    weekendCount >= Math.ceil(variableExpenses.length / 2)
      ? 'Sexta a Domingo'
      : 'Dias úteis (horário comercial)';

  const elapsedDays =
    ceiling.referenceDate < ceiling.periodStart
      ? 0
      : Math.max(
          1,
          diffDaysInclusive(
            ceiling.periodStart,
            ceiling.referenceDate <= ceiling.periodEnd ? ceiling.referenceDate : ceiling.periodEnd
          )
        );
  const avgDailyBudget =
    ceiling.plannedFreeCeilingCents > 0 && ceiling.totalDaysInPeriod > 0
      ? Math.trunc(ceiling.plannedFreeCeilingCents / ceiling.totalDaysInPeriod)
      : 0;

  // Conta quantos dias tiveram gasto livre <= teto médio diário
  const spentByDay = new Map<string, number>();
  let variableSpentUntilRefCents = 0;
  for (const tx of variableExpenses) {
    spentByDay.set(tx.date, (spentByDay.get(tx.date) ?? 0) + tx.amountCents);
    if (tx.date <= ceiling.referenceDate) {
      variableSpentUntilRefCents += tx.amountCents;
    }
  }

  let daysWithinCeiling = 0;
  for (let i = 0; i < elapsedDays; i++) {
    const dayISO = addDaysISO(ceiling.periodStart, i);
    const daySpent = spentByDay.get(dayISO) ?? 0;
    if (avgDailyBudget > 0 && daySpent <= avgDailyBudget) {
      daysWithinCeiling += 1;
    }
  }

  const expectedSpentUntilToday = avgDailyBudget * elapsedDays;
  const estimatedSavingsCents =
    elapsedDays > 0 ? Math.max(0, expectedSpentUntilToday - variableSpentUntilRefCents) : 0;

  return {
    hasEnoughData: variableExpenses.length >= 3,
    variableExpensesCount: variableExpenses.length,
    totalVariableCents,
    peakWindowLabel,
    daysWithinCeiling,
    estimatedSavingsCents,
    items,
  };
}

export { extractMonetaryMentions, interpretAssistantPrompt, validateGeminiSimulationResponse };

/**
 * Extrai valor monetário explícito único do texto do usuário, ignorando datas (DD/MM, YYYY-MM-DD, "dia 15"),
 * porcentagens (15%), parcelas (12x, 12 parcelas), horários (14:30) e quantidades de itens ("2 pizzas", "5 dias").
 * Quando o usuário menciona saldo + valor de operação ("Tenho R$ 500 e quero gastar R$ 100"), extrai apenas o valor da operação (R$ 100).
 * Retorna null quando não houver valor explícito único ou quando houver ambiguidade entre múltiplos valores.
 */
export function extractMonetaryAmountFromPrompt(prompt: string): number | null {
  const interpretation = interpretAssistantPrompt(prompt);
  if (interpretation.kind === 'single_simulation' && interpretation.expectedAmountCents !== null) {
    return interpretation.expectedAmountCents;
  }
  return null;
}

export function analyzeAssistantPrompt(
  prompt: string,
  ceiling: DailyCeilingResult,
  state: WorkspaceState,
  referenceDate: string
): AssistantAnalysis {
  const trimmed = prompt.trim();
  const norm = trimmed.toLowerCase();
  const interpretation = interpretAssistantPrompt(trimmed);
  const reserveBalance = calculateReserveBalanceCents(state.reserveMovements);

  const suggestedCatId =
    suggestCategoryForDescription(trimmed, state.categories, 'despesa') ??
    state.categories.find((c) => c.type === 'despesa' || c.type === 'ambos')?.id ??
    'cat-outros';

  // Caso A: Comparação entre múltiplos valores ("Vale mais gastar R$ 80 ou R$ 120?") -> solicita escolha única
  if (interpretation.kind === 'ambiguous_comparison') {
    const listed = interpretation.candidateAmountsCents.map(centsToBRL).join(' e ');
    return {
      replyText: `Identifiquei mais de um valor em comparação (${listed}) e não escolhi nenhum automaticamente. Informe um único valor para simular o impacto no seu teto livre real de ${centsToBRL(
        ceiling.availableToSpendCents
      )} (${centsToBRL(ceiling.dailyCeilingCents)}/dia para ${ceiling.remainingDays} dias).`,
    };
  }

  // Caso B: Múltiplas operações ou valores simultâneos ("Quero guardar R$ 200 e gastar R$ 50") -> solicita esclarecimento
  if (interpretation.kind === 'ambiguous_multiple') {
    const listed = interpretation.candidateAmountsCents.map(centsToBRL).join(' e ');
    return {
      replyText: `${
        interpretation.clarificationReason ??
        'Detectei múltiplos valores ou operações mistas na mesma pergunta.'
      }${
        listed ? ` (${listed})` : ''
      } Para evitar projeções incorretas, simule uma operação por vez informando apenas um valor. Seu teto livre atual é ${centsToBRL(
        ceiling.availableToSpendCents
      )} (${centsToBRL(ceiling.dailyCeilingCents)}/dia).`,
    };
  }

  // Caso C: Usuário mencionou apenas um saldo ("Tenho R$ 500") sem compra/aporte para simular
  if (interpretation.kind === 'saldo_only') {
    const mentionedNote =
      interpretation.mentionedBalanceCents !== undefined
        ? `Você mencionou ${centsToBRL(interpretation.mentionedBalanceCents)}, mas `
        : '';
    return {
      replyText: `${mentionedNote}o simulador utiliza exclusivamente os dados reais da sua conta ativa: teto livre de ${centsToBRL(
        ceiling.availableToSpendCents
      )} (${centsToBRL(
        ceiling.dailyCeilingCents
      )}/dia para ${ceiling.remainingDays} dias) e reserva de ${centsToBRL(
        reserveBalance
      )}. Informe o valor de uma compra ou aporte se quiser simular o impacto.`,
    };
  }

  // Caso D: Pedido informativo / resumo de microgastos ou padrões (sem simulação numérica)
  if (
    interpretation.kind === 'informative' &&
    /(microgasto|resumo|onde.*gast|padr[aã]o|como funciona|o que [eé] teto)/.test(norm)
  ) {
    const periodTxs = expandTransactionsThroughDate(state, ceiling.periodEnd, ceiling.periodStart).filter(
      (t) =>
        t.date >= ceiling.periodStart &&
        t.date <= ceiling.periodEnd &&
        t.type === 'despesa' &&
        t.status !== 'cancelado' &&
        !t.isReversal &&
        resolveExpenseBudgetKind(t, state.categories) === 'livre'
    );
    const totalLivre = periodTxs.reduce((acc, t) => acc + t.amountCents, 0);
    const topCategory = calculateCategoryBreakdown(periodTxs, state.categories, 'despesa')[0];

    return {
      replyText:
        periodTxs.length === 0
          ? `Você ainda não registrou gastos livres neste ciclo. Seu teto disponível continua intacto em ${centsToBRL(
              ceiling.availableToSpendCents
            )} (${centsToBRL(ceiling.dailyCeilingCents)}/dia).`
          : `Analisei seus ${periodTxs.length} gastos livres deste ciclo: eles somam ${centsToBRL(
              totalLivre
            )}${
              topCategory
                ? `, liderados por ${topCategory.categoryName} (${centsToBRL(topCategory.totalCents)})`
                : ''
            }. Seu teto livre atual é de ${centsToBRL(ceiling.availableToSpendCents)} (${centsToBRL(
              ceiling.dailyCeilingCents
            )}/dia para os próximos ${ceiling.remainingDays} dias).`,
    };
  }

  // Caso E: Simulação determinística com exatamente 1 valor explícito
  if (interpretation.kind === 'single_simulation' && interpretation.expectedAmountCents !== null) {
    const targetAmount = interpretation.expectedAmountCents;
    const isReserveOp = interpretation.expectedOperationKind === 'reserva';

    const balanceClarification =
      interpretation.mentionedBalanceCents !== undefined
        ? ` Considerando seu teto real da conta (sem substituir pelo saldo mencionado de ${centsToBRL(
            interpretation.mentionedBalanceCents
          )}),`
        : '';

    const afterFree = ceiling.availableToSpendCents - targetAmount;
    const afterDaily =
      ceiling.remainingDays > 0 ? truncateCentsPerDay(afterFree, ceiling.remainingDays) : 0;
    const daysImpact =
      ceiling.dailyCeilingCents > 0
        ? (targetAmount / ceiling.dailyCeilingCents).toFixed(1).replace('.', ',')
        : '—';
    const impactPct =
      ceiling.availableToSpendCents > 0
        ? Math.min(100, Math.max(8, Math.round((targetAmount / ceiling.availableToSpendCents) * 100)))
        : 100;

    if (isReserveOp) {
      return {
        replyText: `Simulação com seus dados reais (sem alterar seus lançamentos):${balanceClarification} se você guardar ${centsToBRL(
          targetAmount
        )} na reserva agora, seu teto livre passa de ${centsToBRL(
          ceiling.availableToSpendCents
        )} para ${centsToBRL(afterFree)}, com limite diário ajustado para ${centsToBRL(
          afterDaily
        )}/dia nos próximos ${ceiling.remainingDays} dias.`,
        decisionTitle: `Simulação de Aporte (${centsToBRL(targetAmount)})`,
        amountCents: targetAmount,
        daysImpactText: daysImpact === '—' ? 'Sem teto ativo' : `-${daysImpact} dias de teto`,
        impactBarPercent: impactPct,
        projectedFreeCents: afterFree,
        projectedDailyCents: afterDaily,
        decisionSummary:
          afterFree >= 0
            ? `Projeção: sua saúde financeira continua positiva e sua reserva aumentará ${centsToBRL(targetAmount)} se você confirmar o aporte.`
            : `Atenção: esse aporte simulado ultrapassaria seu teto livre atual em ${centsToBRL(Math.abs(afterFree))}.`,
      };
    }

    const shortDesc =
      /(pizza|delivery)/.test(norm)
        ? 'Delivery / Pizza'
        : /(caf[eé]|padaria)/.test(norm)
        ? 'Café & Padaria'
        : /(uber|transporte)/.test(norm)
        ? 'Transporte / Uber'
        : 'Gasto Planejado via Teto IA';

    return {
      replyText: `Simulação para ${referenceDate.split('-').reverse().join('/')} (sem registrar nenhum gasto):${balanceClarification} hoje você tem ${centsToBRL(
        ceiling.availableToSpendCents
      )} livres para os próximos ${ceiling.remainingDays} dias do ciclo (${centsToBRL(
        ceiling.dailyCeilingCents
      )}/dia).`,
      decisionTitle: `Simulação de Impacto (${centsToBRL(targetAmount)})`,
      amountCents: targetAmount,
      daysImpactText: daysImpact === '—' ? 'Sem teto ativo' : `-${daysImpact} dias de teto`,
      impactBarPercent: impactPct,
      projectedFreeCents: afterFree,
      projectedDailyCents: afterDaily,
      decisionSummary:
        afterFree >= 0
          ? `Projeção: se você decidir registrar esse gasto de ${centsToBRL(
              targetAmount
            )}, seu saldo livre ficará em ${centsToBRL(afterFree)} (${centsToBRL(
              afterDaily
            )}/dia).`
          : `Atenção: esse gasto simulado ultrapassa seu teto livre atual em ${centsToBRL(
              Math.abs(afterFree)
            )}, zerando o teto diário do ciclo.`,
      suggestedDescription: shortDesc,
      suggestedCategoryId: suggestedCatId,
    };
  }

  // Caso F: Pergunta sobre compra ou poupança sem valor explícito -> NUNCA inventa valores
  if (interpretation.kind === 'missing_amount') {
    const isSavingsQuery = /(guardar|guardei|poupar|poupei|reserva|aportar|economizar)/.test(norm);
    if (isSavingsQuery && !/(pizza|delivery|lanche|roupa|compra|comprar|pedir|gastar|pagar)/.test(norm)) {
      return {
        replyText: `Com base nos seus dados reais, sua reserva acumulada está em ${centsToBRL(
          reserveBalance
        )} e seu teto livre disponível neste ciclo é ${centsToBRL(
          ceiling.availableToSpendCents
        )} (${centsToBRL(
          ceiling.dailyCeilingCents
        )}/dia para ${ceiling.remainingDays} dias). Informe o valor específico que deseja simular (ex: "Quanto sobra se eu guardar R$ 100?") para calcular o impacto exato sem registrar automaticamente.`,
      };
    }

    return {
      replyText: `Para simular essa operação com precisão e sem inventar valores, informe o preço ou valor específico (ex: "Posso gastar R$ 55 nisso?"). Hoje seu teto livre real é de ${centsToBRL(
        ceiling.availableToSpendCents
      )} (${centsToBRL(ceiling.dailyCeilingCents)}/dia para ${ceiling.remainingDays} dias).`,
    };
  }

  // Caso G: Consulta direta sobre teto diário, saldo, gastos, economia ou orçamento
  if (/(teto|saldo|caixa|quanto.*tenho|quanto.*gastei|quanto posso gastar|or[cç]amento|economi|dispon[ií]vel|reserva)/.test(norm)) {
    if (
      ceiling.periodRevenuesCents === 0 &&
      ceiling.periodExpensesCents === 0 &&
      ceiling.carryoverBeforePeriodCents === 0 &&
      reserveBalance === 0
    ) {
      return {
        replyText:
          'Ainda não há movimentações suficientes registradas neste ciclo para analisar seus padrões de gasto. Cadastre receitas e despesas pelo botão + para liberar o cálculo completo.',
      };
    }

    return {
      replyText: `Resumo real do seu ciclo atual: receitas confirmadas de ${centsToBRL(
        ceiling.periodRevenuesCents
      )}, gastos fixos de ${centsToBRL(ceiling.periodFixedExpensesCents)}, gastos livres de ${centsToBRL(
        ceiling.periodVariableExpensesCents
      )} e saldo na reserva de ${centsToBRL(reserveBalance)}. Seu teto livre disponível é ${centsToBRL(
        ceiling.availableToSpendCents
      )} (${centsToBRL(ceiling.dailyCeilingCents)}/dia para ${ceiling.remainingDays} dias).`,
    };
  }

  return {
    replyText: `Com base nos dados reais desta conta, você tem ${centsToBRL(
      ceiling.availableToSpendCents
    )} de teto livre para ${ceiling.remainingDays} dias restantes (${centsToBRL(
      ceiling.dailyCeilingCents
    )}/dia). Para simular uma compra ou aporte sem registrar automaticamente, informe o valor desejado (ex: "Posso gastar R$ 45 no cinema?").`,
  };
}

/**
 * Constrói a memória de cálculo transparente do Teto Gastável Diário,
 * explicando cada componente, itens segregados (receitas pendentes, parcelas futuras)
 * e os motivos exatos de aumento ou redução em relação a ontem.
 */
export function buildCeilingExplanation(
  ceiling: DailyCeilingResult,
  state: WorkspaceState
): CeilingExplanation {
  const steps: CeilingCalculationStep[] = [
    {
      id: 'carryover',
      label: 'Saldo acumulado de períodos anteriores',
      amountCents: ceiling.carryoverBeforePeriodCents,
      sign: ceiling.carryoverBeforePeriodCents >= 0 ? '+' : '-',
      detail: 'Apenas receitas e despesas confirmadas (pagas) menos reservas antes do ciclo atual.',
    },
    {
      id: 'revenues',
      label: 'Receitas efetivamente recebidas no ciclo',
      amountCents: ceiling.periodRevenuesCents,
      sign: '+',
      detail: 'Somente entradas marcadas como confirmadas/pagas entram no dinheiro disponível.',
    },
    {
      id: 'fixed',
      label: 'Despesas fixas & compromissos do ciclo',
      amountCents: ceiling.periodFixedExpensesCents,
      sign: '-',
      detail:
        ceiling.periodInstallmentExpensesCents > 0
          ? `Inclui ${centsToBRL(ceiling.periodInstallmentExpensesCents)} em parcelas que vencem neste ciclo.`
          : 'Compromissos fixos e recorrências pagas ou pendentes deste ciclo.',
    },
    {
      id: 'variable',
      label: 'Despesas variáveis já realizadas no ciclo',
      amountCents: ceiling.periodVariableExpensesCents,
      sign: '-',
      detail: 'Gastos livres do dia a dia já registrados no período.',
    },
    {
      id: 'reserve',
      label: 'Reserva financeira líquida do ciclo',
      amountCents: ceiling.periodReserveNetCents,
      sign: ceiling.periodReserveNetCents >= 0 ? '-' : '+',
      detail:
        ceiling.periodReserveNetCents >= 0
          ? 'Aportes separados para metas/reserva (não contam como despesa, mas protegem o teto).'
          : 'Resgates líquidos da reserva devolvidos ao orçamento livre do ciclo.',
    },
    {
      id: 'available',
      label: 'Saldo livre sustentável até o fim do ciclo',
      amountCents: ceiling.availableToSpendCents,
      sign: '=',
      detail:
        ceiling.availableToSpendCents <= 0
          ? 'Saldo livre esgotado ou negativo: teto diário travado em R$ 0,00 para evitar endividamento.'
          : `Dividido por ${ceiling.remainingDays} ${ceiling.remainingDays === 1 ? 'dia restante' : 'dias restantes'} (truncado sem arredondar para cima).`,
    },
    {
      id: 'daily',
      label: 'Teto Gastável Diário',
      amountCents: ceiling.dailyCeilingCents,
      sign: '=',
      detail: ceiling.isPeriodClosed
        ? 'Ciclo já encerrado — teto diário fechado em R$ 0,00.'
        : ceiling.dailyCeilingCents === 0
        ? 'R$ 0,00/dia: regularize despesas ou revise aportes/pendentes para recuperar margem diária.'
        : `Limite seguro de ${centsToBRL(ceiling.dailyCeilingCents)} por dia para hoje.`,
    },
  ];

  const segregatedNotes: string[] = [];
  if (ceiling.periodPendingRevenuesCents > 0) {
    segregatedNotes.push(
      `Receitas pendentes de ${centsToBRL(ceiling.periodPendingRevenuesCents)} estão segregadas e NÃO aumentam o teto até confirmação de recebimento.`
    );
  }
  if (ceiling.overduePriorExpensesCount > 0) {
    segregatedNotes.push(
      `Existem ${ceiling.overduePriorExpensesCount} despesa(s) pendente(s) vencida(s) antes deste ciclo (${centsToBRL(
        ceiling.overduePriorExpensesCents
      )}). Quite ou cancele no extrato para evitar distorção de caixa.`
    );
  }
  if (ceiling.futureCommitmentsCount > 0) {
    segregatedNotes.push(
      `${ceiling.futureCommitmentsCount} compromisso(s) futuro(s) pós-ciclo (${centsToBRL(
        ceiling.futureCommitmentsCents
      )}) já estão mapeados para os próximos períodos.`
    );
  }
  const activeGoalsCount = state.goals.filter((g) => !g.isArchived).length;
  if (activeGoalsCount > 0) {
    const reserveTotal = calculateReserveBalanceCents(state.reserveMovements);
    segregatedNotes.push(
      `Sua reserva acumulada (${centsToBRL(
        reserveTotal
      )}) sustenta ${activeGoalsCount} meta(s) ativa(s) separada(s) do dinheiro de gasto diário.`
    );
  }

  const deltaFactors: string[] = [];
  if (ceiling.todayRevenuesCents > 0) {
    deltaFactors.push(`+ ${centsToBRL(ceiling.todayRevenuesCents)} em receitas confirmadas hoje`);
  }
  if (ceiling.todayExpensesCents > 0) {
    deltaFactors.push(`- ${centsToBRL(ceiling.todayExpensesCents)} em despesas registradas para hoje`);
  }
  if (ceiling.todayReserveNetCents > 0) {
    deltaFactors.push(`- ${centsToBRL(ceiling.todayReserveNetCents)} enviados para a reserva hoje`);
  } else if (ceiling.todayReserveNetCents < 0) {
    deltaFactors.push(`+ ${centsToBRL(Math.abs(ceiling.todayReserveNetCents))} resgatados da reserva hoje`);
  }

  let deltaSummary = '';
  if (ceiling.isPeriodClosed) {
    deltaSummary = 'Ciclo financeiro encerrado; o teto diário foi fechado em R$ 0,00.';
  } else if (ceiling.dailyCeilingCents === 0) {
    deltaSummary =
      'Seu teto diário está em R$ 0,00 porque os compromissos e reservas do ciclo superam ou igualam o dinheiro disponível confirmado.';
  } else if (ceiling.dailyCarryoverDeltaCents > 0) {
    deltaSummary = `Seu teto diário subiu ${centsToBRL(
      ceiling.dailyCarryoverDeltaCents
    )} em relação a ontem (${centsToBRL(ceiling.previousDayCeilingCents)} → ${centsToBRL(
      ceiling.dailyCeilingCents
    )})${
      deltaFactors.length === 0
        ? ' pela redistribuição natural da sobra de ontem nos dias restantes.'
        : '.'
    }`;
  } else if (ceiling.dailyCarryoverDeltaCents < 0) {
    deltaSummary = `Seu teto diário recuou ${centsToBRL(
      Math.abs(ceiling.dailyCarryoverDeltaCents)
    )} em relação a ontem (${centsToBRL(ceiling.previousDayCeilingCents)} → ${centsToBRL(
      ceiling.dailyCeilingCents
    )})${deltaFactors.length > 0 ? ' devido às movimentações de hoje.' : '.'}`;
  } else {
    deltaSummary = `Teto diário estável em ${centsToBRL(ceiling.dailyCeilingCents)}/dia em comparação a ontem.`;
  }

  const formulaSummary = `${centsToBRL(ceiling.availableToSpendCents)} livre ÷ ${Math.max(
    0,
    ceiling.remainingDays
  )} dias = ${centsToBRL(ceiling.dailyCeilingCents)}/dia`;

  return {
    steps,
    segregatedNotes,
    deltaSummary,
    deltaFactors,
    formulaSummary,
  };
}

/**
 * Identifica riscos financeiros objetivos com base nos dados reais do ciclo, reserva e metas.
 */
export function analyzeFinancialRisks(
  state: WorkspaceState,
  ceiling: DailyCeilingResult,
  periodTransactions: Transaction[]
): FinancialRiskItem[] {
  const risks: FinancialRiskItem[] = [];

  if (ceiling.isDeficit) {
    risks.push({
      id: 'risk-deficit',
      code: 'DEFICIT',
      severity: 'critico',
      title: 'Orçamento em déficit no ciclo',
      description: `Seus compromissos superam os recursos confirmados em ${centsToBRL(
        Math.abs(ceiling.availableToSpendCents)
      )}. O Teto Diário foi travado em R$ 0,00 para proteger sua saúde financeira.`,
      metricLabel: `Déficit ${centsToBRL(Math.abs(ceiling.availableToSpendCents))}`,
    });
  }

  if (ceiling.overduePriorExpensesCount > 0) {
    risks.push({
      id: 'risk-overdue-prior',
      code: 'OVERDUE_PRIOR_EXPENSES',
      severity: 'critico',
      title: `${ceiling.overduePriorExpensesCount} conta(s) pendente(s) de ciclo anterior`,
      description: `Há ${centsToBRL(
        ceiling.overduePriorExpensesCents
      )} em despesas anteriores ainda marcadas como pendentes. Confirme o pagamento ou cancele no extrato para manter o saldo real fiel.`,
      metricLabel: centsToBRL(ceiling.overduePriorExpensesCents),
    });
  }

  const todayVariableSpent = periodTransactions
    .filter(
      (tx) =>
        tx.status !== 'cancelado' &&
        !tx.isReversal &&
        tx.type === 'despesa' &&
        tx.date === ceiling.referenceDate &&
        resolveExpenseBudgetKind(tx, state.categories) === 'livre'
    )
    .reduce((acc, tx) => acc + tx.amountCents, 0);

  if (!ceiling.isPeriodClosed && ceiling.dailyCeilingCents > 0 && todayVariableSpent > ceiling.dailyCeilingCents) {
    risks.push({
      id: 'risk-today-overspend',
      code: 'TODAY_OVERSPEND',
      severity: 'atencao',
      title: 'Teto de hoje ultrapassado',
      description: `Os gastos variáveis de hoje (${centsToBRL(
        todayVariableSpent
      )}) passaram do limite diário de ${centsToBRL(
        ceiling.dailyCeilingCents
      )}. Os próximos dias absorverão a diferença.`,
      metricLabel: `+${centsToBRL(todayVariableSpent - ceiling.dailyCeilingCents)}`,
    });
  }

  if (ceiling.periodPendingRevenuesCents > 0 && ceiling.availableToSpendCents <= 0) {
    risks.push({
      id: 'risk-pending-rev',
      code: 'PENDING_REVENUE_DEPENDENCY',
      severity: 'atencao',
      title: 'Dependência de receita ainda não recebida',
      description: `Você tem ${centsToBRL(
        ceiling.periodPendingRevenuesCents
      )} a receber no ciclo, mas esse valor só entra no teto quando o dinheiro efetivamente cair na conta.`,
      metricLabel: centsToBRL(ceiling.periodPendingRevenuesCents),
    });
  }

  const reserveBalanceCents = calculateReserveBalanceCents(state.reserveMovements);
  if (
    state.profile.emergencyReserveTargetCents > 0 &&
    reserveBalanceCents < Math.trunc(state.profile.emergencyReserveTargetCents * 0.25)
  ) {
    const pct = Math.round((reserveBalanceCents / state.profile.emergencyReserveTargetCents) * 100);
    risks.push({
      id: 'risk-low-reserve',
      code: 'LOW_EMERGENCY_RESERVE',
      severity: 'info',
      title: 'Reserva de emergência abaixo de 25% da meta',
      description: `Sua reserva atual (${centsToBRL(
        reserveBalanceCents
      )}) cobre ${pct}% do objetivo de ${centsToBRL(state.profile.emergencyReserveTargetCents)}.`,
      metricLabel: `${pct}% da meta`,
    });
  }

  if (
    ceiling.futureCommitmentsCents > 0 &&
    ceiling.periodRevenuesCents > 0 &&
    ceiling.futureCommitmentsCents > Math.trunc(ceiling.periodRevenuesCents * 0.45)
  ) {
    risks.push({
      id: 'risk-future-commitments',
      code: 'HIGH_FUTURE_COMMITMENTS',
      severity: 'atencao',
      title: 'Compromissos futuros elevados para o próximo ciclo',
      description: `Parcelas e recorrências já previstas somam ${centsToBRL(
        ceiling.futureCommitmentsCents
      )} após este ciclo, exigindo cautela em novos parcelamentos.`,
      metricLabel: centsToBRL(ceiling.futureCommitmentsCents),
    });
  }

  const consistency = analyzeReserveGoalConsistency(state);
  if (!consistency.isConsistent) {
    risks.push({
      id: 'risk-reserve-goal',
      code: 'RESERVE_GOAL_DIVERGENCE',
      severity: 'atencao',
      title: 'Divergência entre Reserva e Metas',
      description:
        consistency.issues[0]?.message ??
        'Há diferença entre o saldo da reserva e as alocações em metas. Utilize a conciliação na tela Metas & Reserva.',
    });
  }

  return risks;
}

/**
 * Lista próximos compromissos pendentes/agendados a partir da data de referência.
 */
export function getUpcomingCommitments(
  state: WorkspaceState,
  referenceDate: string,
  horizonEnd: string,
  limit = 6
): UpcomingCommitmentItem[] {
  const expanded = expandTransactionsThroughDate(state, horizonEnd, referenceDate);
  const catMap = new Map(state.categories.map((c) => [c.id, c.name]));

  const upcoming = expanded
    .filter(
      (tx) =>
        tx.status === 'pendente' &&
        !tx.isReversal &&
        tx.type === 'despesa' &&
        tx.date >= referenceDate &&
        tx.date <= horizonEnd
    )
    .sort((a, b) => {
      if (a.date !== b.date) return a.date.localeCompare(b.date);
      return b.amountCents - a.amountCents;
    })
    .slice(0, limit);

  return upcoming.map((tx) => {
    const daysUntil = Math.max(0, diffDaysInclusive(referenceDate, tx.date) - 1);
    const kindLabel = tx.installmentGroupId
      ? 'Parcela'
      : tx.recurrenceRuleId
      ? 'Recorrente'
      : resolveExpenseBudgetKind(tx, state.categories) === 'fixo'
      ? 'Fixo'
      : 'Previsto';

    return {
      id: tx.id,
      description: tx.description,
      date: tx.date,
      amountCents: tx.amountCents,
      categoryId: tx.categoryId,
      categoryName: catMap.get(tx.categoryId) ?? 'Outros',
      kindLabel,
      daysUntil,
    };
  });
}

/**
 * Cenário ilustrativo realista calculado pelo próprio motor financeiro
 * para explicar o funcionamento do Teto Diário ao usuário.
 */
export function getIllustrativeCeilingScenario(): {
  title: string;
  ceiling: DailyCeilingResult;
  explanation: CeilingExplanation;
} {
  const sampleState: WorkspaceState = {
    version: 3,
    isDemoData: true,
    skippedOccurrenceKeys: [],
    categories: [
      { id: 'ex-sal', name: 'Salário', type: 'receita', color: '#10B981', isDefault: true },
      { id: 'ex-mor', name: 'Moradia', type: 'despesa', color: '#6366F1', isDefault: true },
      { id: 'ex-ali', name: 'Alimentação', type: 'despesa', color: '#E53935', isDefault: true },
    ],
    recurringRules: [],
    goals: [],
    goalAllocations: [],
    settings: { cycleClosingDay: 0 },
    profile: {
      name: 'Exemplo Ilustrativo',
      roleLabel: 'Simulação Didática',
      email: 'exemplo@teto.app',
      monthlyNetIncomeCents: 180000,
      monthlyFixedExpensesCents: 90000,
      monthlyReserveGoalCents: 10000,
      emergencyReserveTargetCents: 540000,
      plan: 'free',
      proactiveAlerts: true,
      biometricLock: false,
      level: 1,
    },
    transactions: [
      {
        id: 'ex-prev-saldo',
        type: 'receita',
        description: 'Sobra confirmada do mês anterior',
        amountCents: 30000,
        date: '2026-10-25',
        categoryId: 'ex-sal',
        status: 'pago',
        createdAt: '2026-10-25T10:00:00Z',
      },
      {
        id: 'ex-sal-1',
        type: 'receita',
        description: 'Salário recebido',
        amountCents: 180000,
        date: '2026-11-05',
        categoryId: 'ex-sal',
        status: 'pago',
        createdAt: '2026-11-05T10:00:00Z',
      },
      {
        id: 'ex-pend-rev',
        type: 'receita',
        description: 'Freela a receber (não entra ainda)',
        amountCents: 40000,
        date: '2026-11-26',
        categoryId: 'ex-sal',
        status: 'pendente',
        createdAt: '2026-11-20T10:00:00Z',
      },
      {
        id: 'ex-fixo-1',
        type: 'despesa',
        description: 'Aluguel e contas fixas',
        amountCents: 70000,
        date: '2026-11-08',
        categoryId: 'ex-mor',
        status: 'pago',
        budgetKind: 'fixo',
        createdAt: '2026-11-08T10:00:00Z',
      },
      {
        id: 'ex-parc-1',
        type: 'despesa',
        description: 'Parcela do ciclo (2/6)',
        amountCents: 20000,
        date: '2026-11-25',
        categoryId: 'ex-mor',
        status: 'pendente',
        budgetKind: 'fixo',
        installmentGroupId: 'ex-inst',
        installmentNumber: 2,
        totalInstallments: 6,
        createdAt: '2026-11-01T10:00:00Z',
      },
      {
        id: 'ex-var-1',
        type: 'despesa',
        description: 'Mercado e gastos livres até hoje',
        amountCents: 30000,
        date: '2026-11-18',
        categoryId: 'ex-ali',
        status: 'pago',
        budgetKind: 'livre',
        createdAt: '2026-11-18T10:00:00Z',
      },
    ],
    reserveMovements: [
      {
        id: 'ex-res-1',
        type: 'aporte',
        amountCents: 10000,
        date: '2026-11-10',
        description: 'Aporte mensal na reserva',
        createdAt: '2026-11-10T10:00:00Z',
      },
    ],
  };

  // Saldo livre: 300 + 1800 - 700 - 200 - 300 - 100 = R$ 800,00 / 10 dias restantes = R$ 80,00/dia
  const ceiling = calculateDailyCeiling(sampleState, '2026-11-01', '2026-11-30', '2026-11-21');
  const explanation = buildCeilingExplanation(ceiling, sampleState);
  return {
    title: 'Exemplo prático (10 dias restantes no ciclo)',
    ceiling,
    explanation,
  };
}

