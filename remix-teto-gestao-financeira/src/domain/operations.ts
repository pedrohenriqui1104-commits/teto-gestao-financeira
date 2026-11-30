import {
  analyzeReserveGoalConsistency,
  calculateReserveBalanceCents,
  createReversalPair,
  expandTransactionsThroughDate,
  generateInstallments,
  getGoalAllocationSignedCents,
  MAX_INSTALLMENTS,
  resolveExpenseBudgetKind,
} from './ceilingEngine.ts';
import {
  addMonthsISO,
  extractComparableTimeKey,
  getTodayISO,
  isValidISODate,
  isValidOccurredAt,
} from './formatters.ts';
import type {
  BudgetProfile,
  Category,
  ExpenseBudgetKind,
  Goal,
  GoalAllocation,
  PlanTier,
  ReconciliationQuarantineEntry,
  RecurrenceFrequency,
  RecurringRule,
  ReserveMovement,
  Transaction,
  TransactionType,
  WorkspaceState,
} from './types.ts';

export type OperationResult<TExtras = object> =
  | ({ ok: true; state: WorkspaceState } & TExtras)
  | { ok: false; error: string };

let idSequence = 0;

function collectAllWorkspaceIds(state: WorkspaceState): Set<string> {
  const ids = new Set<string>();
  for (const tx of state.transactions) ids.add(tx.id);
  for (const r of state.recurringRules) ids.add(r.id);
  for (const m of state.reserveMovements) ids.add(m.id);
  for (const g of state.goals) ids.add(g.id);
  for (const a of state.goalAllocations ?? []) ids.add(a.id);
  for (const q of state.reconciliationQuarantine ?? []) ids.add(q.id);
  for (const c of state.categories) ids.add(c.id);
  return ids;
}

function makeUniqueId(prefix: string, existingIds: Set<string>, preferExactPrefix = false): string {
  if (preferExactPrefix && !existingIds.has(prefix)) {
    existingIds.add(prefix);
    return prefix;
  }
  let candidate = '';
  do {
    idSequence = (idSequence + 1) % 1_000_000;
    const rand = Math.random().toString(36).slice(2, 7);
    candidate = `${prefix}_${Date.now().toString(36)}_${idSequence.toString(36)}_${rand}`;
  } while (existingIds.has(candidate));
  existingIds.add(candidate);
  return candidate;
}

function normalizeOccurredAt(raw?: string): { ok: true; value?: string } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: undefined };
  if (!isValidOccurredAt(trimmed) || !extractComparableTimeKey(trimmed)) {
    return { ok: false, error: 'Horário inválido. Utilize o formato HH:MM.' };
  }
  return { ok: true, value: trimmed };
}

function validateCategory(categories: Category[], categoryId: string): boolean {
  return categories.some((c) => c.id === categoryId);
}

export interface SaveTransactionInput {
  editingId?: string;
  editingSnapshot?: Transaction | null;
  type: TransactionType;
  description: string;
  amountCents: number;
  date: string;
  occurredAt?: string;
  categoryId: string;
  budgetKind?: ExpenseBudgetKind;
  status: 'pago' | 'pendente';
  paymentMethodLabel?: string;
  notes?: string;
  applyToPendingGroup?: boolean;
}

export function saveTransactionOperation(
  state: WorkspaceState,
  input: SaveTransactionInput
): OperationResult<{ transaction: Transaction }> {
  const description = input.description.trim();
  if (!description) {
    return { ok: false, error: 'Informe uma descrição ou estabelecimento válido.' };
  }
  if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
    return { ok: false, error: 'O valor deve ser maior que zero (em centavos inteiros).' };
  }
  if (!isValidISODate(input.date)) {
    return { ok: false, error: 'Informe uma data válida (AAAA-MM-DD).' };
  }
  const timeRes = normalizeOccurredAt(input.occurredAt);
  if (!timeRes.ok) {
    return { ok: false, error: timeRes.error };
  }
  if (!validateCategory(state.categories, input.categoryId)) {
    return { ok: false, error: 'Categoria selecionada não existe nesta conta.' };
  }

  const existingIds = collectAllWorkspaceIds(state);
  const nowIso = new Date().toISOString();

  // Caso 1: Materializar e editar ocorrência virtual recorrente
  if (
    input.editingId &&
    input.editingSnapshot?.isVirtualRecurring &&
    input.editingSnapshot.occurrenceKey
  ) {
    const alreadyMaterialized = state.transactions.some(
      (t) => t.occurrenceKey === input.editingSnapshot!.occurrenceKey
    );
    if (alreadyMaterialized) {
      return {
        ok: false,
        error: 'Esta ocorrência recorrente já foi materializada no extrato.',
      };
    }

    const materialized: Transaction = {
      ...input.editingSnapshot,
      id: makeUniqueId('tx_mat', existingIds),
      type: input.type,
      description,
      amountCents: input.amountCents,
      date: input.date,
      occurredAt: timeRes.value,
      categoryId: input.categoryId,
      budgetKind: input.type === 'despesa' ? input.budgetKind : undefined,
      status: input.status,
      paymentMethodLabel: input.paymentMethodLabel,
      notes: input.notes,
      isVirtualRecurring: false,
    };

    return {
      ok: true,
      transaction: materialized,
      state: {
        ...state,
        isDemoData: false,
        transactions: [...state.transactions, materialized],
      },
    };
  }

  // Caso 2: Editar movimentação existente
  if (input.editingId) {
    const existing = state.transactions.find((t) => t.id === input.editingId);
    if (!existing) {
      return { ok: false, error: 'Movimentação não encontrada para edição.' };
    }
    if (existing.status === 'cancelado' || existing.isReversal) {
      return { ok: false, error: 'Movimentações estornadas ou canceladas não podem ser alteradas.' };
    }

    const updatedTx: Transaction = {
      ...existing,
      type: input.type,
      description,
      amountCents: input.amountCents,
      date: input.date,
      occurredAt: timeRes.value,
      categoryId: input.categoryId,
      budgetKind: input.type === 'despesa' ? input.budgetKind : undefined,
      status: input.status,
      paymentMethodLabel: input.paymentMethodLabel ?? existing.paymentMethodLabel,
      notes: input.notes ?? existing.notes,
    };

    const groupId = existing.installmentGroupId;
    const baseTitle = description.replace(/\s*\(\d+\/\d+\)\s*$/, '').trim();

    const nextTransactions = state.transactions.map((tx) => {
      if (tx.id === existing.id) return updatedTx;
      if (
        input.applyToPendingGroup &&
        groupId &&
        tx.installmentGroupId === groupId &&
        tx.status === 'pendente' &&
        !tx.isReversal &&
        !tx.reversedById
      ) {
        const suffix =
          tx.installmentNumber && tx.totalInstallments
            ? ` (${tx.installmentNumber}/${tx.totalInstallments})`
            : '';
        return {
          ...tx,
          description: baseTitle ? `${baseTitle}${suffix}` : tx.description,
          categoryId: input.categoryId,
          budgetKind: input.type === 'despesa' ? input.budgetKind : tx.budgetKind,
        };
      }
      return tx;
    });

    return {
      ok: true,
      transaction: updatedTx,
      state: {
        ...state,
        isDemoData: false,
        transactions: nextTransactions,
      },
    };
  }

  // Caso 3: Novo lançamento único
  const created: Transaction = {
    id: makeUniqueId('tx', existingIds),
    type: input.type,
    description,
    amountCents: input.amountCents,
    date: input.date,
    occurredAt: timeRes.value,
    categoryId: input.categoryId,
    status: input.status,
    budgetKind: input.type === 'despesa' ? input.budgetKind : undefined,
    paymentMethodLabel: input.paymentMethodLabel,
    notes: input.notes,
    createdAt: nowIso,
  };

  return {
    ok: true,
    transaction: created,
    state: {
      ...state,
      isDemoData: false,
      transactions: [created, ...state.transactions],
    },
  };
}

export interface CreateInstallmentsInput {
  description: string;
  totalAmountCents: number;
  installmentsCount: number;
  purchaseDate: string;
  firstDueDate: string;
  categoryId: string;
  budgetKind?: ExpenseBudgetKind;
  firstInstallmentPaid: boolean;
  notes?: string;
}

export function createInstallmentsOperation(
  state: WorkspaceState,
  input: CreateInstallmentsInput
): OperationResult<{ installments: Transaction[] }> {
  if (!validateCategory(state.categories, input.categoryId)) {
    return { ok: false, error: 'Categoria selecionada não existe nesta conta.' };
  }
  if (
    !Number.isInteger(input.installmentsCount) ||
    input.installmentsCount < 2 ||
    input.installmentsCount > MAX_INSTALLMENTS
  ) {
    return {
      ok: false,
      error: `O parcelamento deve ter entre 2 e ${MAX_INSTALLMENTS} parcelas.`,
    };
  }

  try {
    const installments = generateInstallments({
      ...input,
      existingTransactions: state.transactions,
    });
    return {
      ok: true,
      installments,
      state: {
        ...state,
        isDemoData: false,
        transactions: [...installments, ...state.transactions],
      },
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Erro ao gerar parcelamento.',
    };
  }
}

export function deleteTransactionOperation(
  state: WorkspaceState,
  tx: Transaction
): OperationResult {
  if (!tx.isVirtualRecurring) {
    const existing = state.transactions.find((item) => item.id === tx.id);
    if (!existing) {
      return { ok: false, error: 'Movimentação não encontrada para exclusão.' };
    }
    if (existing.status === 'cancelado' || existing.isReversal || existing.reversedById) {
      return {
        ok: false,
        error:
          'Registros estornados ou de estorno são protegidos para auditoria e não podem ser excluídos.',
      };
    }
  }

  const skipped =
    tx.occurrenceKey && !state.skippedOccurrenceKeys.includes(tx.occurrenceKey)
      ? [...state.skippedOccurrenceKeys, tx.occurrenceKey]
      : state.skippedOccurrenceKeys;

  const nextTransactions = tx.isVirtualRecurring
    ? state.transactions
    : state.transactions.filter((item) => item.id !== tx.id);

  return {
    ok: true,
    state: {
      ...state,
      isDemoData: false,
      skippedOccurrenceKeys: skipped,
      transactions: nextTransactions,
    },
  };
}

export function deleteInstallmentGroupOperation(
  state: WorkspaceState,
  groupId: string
): OperationResult<{ removedCount: number; preservedReversedCount: number }> {
  const groupItems = state.transactions.filter((item) => item.installmentGroupId === groupId);
  if (groupItems.length === 0) {
    return { ok: false, error: 'Nenhuma parcela encontrada para este parcelamento.' };
  }

  let removedCount = 0;
  let preservedReversedCount = 0;

  const nextTransactions = state.transactions.filter((item) => {
    if (item.installmentGroupId !== groupId) return true;
    const isProtectedAudit = Boolean(item.reversedById) || Boolean(item.isReversal) || item.status === 'cancelado';
    if (isProtectedAudit) {
      preservedReversedCount += 1;
      return true;
    }
    removedCount += 1;
    return false;
  });

  if (removedCount === 0) {
    return {
      ok: false,
      error: 'Todas as parcelas deste parcelamento já estão estornadas ou canceladas para auditoria.',
    };
  }

  return {
    ok: true,
    removedCount,
    preservedReversedCount,
    state: {
      ...state,
      isDemoData: false,
      transactions: nextTransactions,
    },
  };
}

export function toggleTransactionStatusOperation(
  state: WorkspaceState,
  tx: Transaction
): OperationResult<{ nextStatus: 'pago' | 'pendente' }> {
  if (tx.status === 'cancelado' || tx.isReversal) {
    return { ok: false, error: 'Não é possível alterar o status de um item cancelado ou estorno.' };
  }

  const nextStatus: 'pago' | 'pendente' = tx.status === 'pago' ? 'pendente' : 'pago';
  const existingIds = collectAllWorkspaceIds(state);

  if (tx.isVirtualRecurring && tx.occurrenceKey) {
    if (state.transactions.some((item) => item.occurrenceKey === tx.occurrenceKey)) {
      return { ok: false, error: 'Esta ocorrência recorrente já foi materializada no extrato.' };
    }
    const materialized: Transaction = {
      ...tx,
      id: makeUniqueId('tx_mat', existingIds),
      status: nextStatus,
      isVirtualRecurring: false,
    };
    return {
      ok: true,
      nextStatus,
      state: {
        ...state,
        isDemoData: false,
        transactions: [...state.transactions, materialized],
      },
    };
  }

  const exists = state.transactions.some((item) => item.id === tx.id);
  if (!exists) {
    return { ok: false, error: 'Movimentação não encontrada.' };
  }

  return {
    ok: true,
    nextStatus,
    state: {
      ...state,
      isDemoData: false,
      transactions: state.transactions.map((item) =>
        item.id === tx.id ? { ...item, status: nextStatus } : item
      ),
    },
  };
}

export function reverseTransactionOperation(
  state: WorkspaceState,
  tx: Transaction,
  reversalDate: string = getTodayISO(),
  reason = 'Estorno solicitado no extrato'
): OperationResult<{ reversalEntry: Transaction }> {
  if (!isValidISODate(reversalDate)) {
    return { ok: false, error: 'Data do estorno inválida.' };
  }

  const existingIds = collectAllWorkspaceIds(state);
  if (tx.isVirtualRecurring && tx.occurrenceKey) {
    if (state.transactions.some((item) => item.occurrenceKey === tx.occurrenceKey)) {
      return {
        ok: false,
        error: 'Esta ocorrência recorrente já foi materializada no extrato. Atualize e estorne o item real.',
      };
    }
  } else if (!state.transactions.some((item) => item.id === tx.id)) {
    return { ok: false, error: 'Movimentação não encontrada para estorno.' };
  }

  const baseTx: Transaction =
    tx.isVirtualRecurring && tx.occurrenceKey
      ? {
          ...tx,
          id: makeUniqueId('tx_mat', existingIds),
          isVirtualRecurring: false,
        }
      : state.transactions.find((item) => item.id === tx.id) ?? tx;

  // Bloqueia estorno duplicado verificando também relatedTransactionId
  const alreadyHasReversal = state.transactions.some(
    (item) => item.isReversal && item.relatedTransactionId === baseTx.id
  );
  if (alreadyHasReversal) {
    return { ok: false, error: 'Já existe um registro de estorno para esta movimentação.' };
  }

  try {
    const pair = createReversalPair(baseTx, reversalDate, reason);
    const uniqueReversalId = existingIds.has(pair.reversalEntry.id)
      ? makeUniqueId('rev', existingIds)
      : pair.reversalEntry.id;
    existingIds.add(uniqueReversalId);
    const reversalEntry: Transaction = {
      ...pair.reversalEntry,
      id: uniqueReversalId,
    };
    const updatedOriginal: Transaction = {
      ...pair.updatedOriginal,
      reversedById: uniqueReversalId,
    };

    const nextTransactions = tx.isVirtualRecurring
      ? [...state.transactions, updatedOriginal, reversalEntry]
      : [
          ...state.transactions.map((item) => (item.id === baseTx.id ? updatedOriginal : item)),
          reversalEntry,
        ];

    return {
      ok: true,
      reversalEntry,
      state: {
        ...state,
        isDemoData: false,
        transactions: nextTransactions,
      },
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Não foi possível estornar a movimentação.',
    };
  }
}

export function createRecurringRuleOperation(
  state: WorkspaceState,
  ruleInput: {
    type: TransactionType;
    description: string;
    amountCents: number;
    categoryId: string;
    budgetKind?: ExpenseBudgetKind;
    frequency: RecurrenceFrequency;
    startDate: string;
    endDate?: string;
    defaultStatus: 'pago' | 'pendente';
    active: boolean;
  }
): OperationResult<{ rule: RecurringRule }> {
  const description = ruleInput.description.trim();
  if (!description) {
    return { ok: false, error: 'Informe uma descrição para a recorrência.' };
  }
  if (!Number.isInteger(ruleInput.amountCents) || ruleInput.amountCents <= 0) {
    return { ok: false, error: 'O valor da recorrência deve ser maior que zero.' };
  }
  if (!isValidISODate(ruleInput.startDate)) {
    return { ok: false, error: 'Data inicial da recorrência inválida.' };
  }
  if (ruleInput.endDate && (!isValidISODate(ruleInput.endDate) || ruleInput.endDate < ruleInput.startDate)) {
    return { ok: false, error: 'A data final deve ser igual ou posterior à data inicial.' };
  }
  if (!validateCategory(state.categories, ruleInput.categoryId)) {
    return { ok: false, error: 'Categoria da recorrência não encontrada.' };
  }

  const existingIds = collectAllWorkspaceIds(state);
  const rule: RecurringRule = {
    ...ruleInput,
    description,
    budgetKind: ruleInput.type === 'despesa' ? ruleInput.budgetKind : undefined,
    id: makeUniqueId('rec', existingIds),
    createdAt: new Date().toISOString(),
  };

  return {
    ok: true,
    rule,
    state: {
      ...state,
      isDemoData: false,
      recurringRules: [rule, ...state.recurringRules],
    },
  };
}

export function toggleRecurringRuleOperation(
  state: WorkspaceState,
  ruleId: string
): OperationResult {
  if (!state.recurringRules.some((r) => r.id === ruleId)) {
    return { ok: false, error: 'Regra recorrente não encontrada.' };
  }
  return {
    ok: true,
    state: {
      ...state,
      isDemoData: false,
      recurringRules: state.recurringRules.map((rule) =>
        rule.id === ruleId ? { ...rule, active: !rule.active } : rule
      ),
    },
  };
}

export function deleteRecurringRuleOperation(
  state: WorkspaceState,
  ruleId: string
): OperationResult {
  if (!state.recurringRules.some((r) => r.id === ruleId)) {
    return { ok: false, error: 'Regra recorrente não encontrada.' };
  }
  return {
    ok: true,
    state: {
      ...state,
      isDemoData: false,
      recurringRules: state.recurringRules.filter((r) => r.id !== ruleId),
    },
  };
}

export function createReserveMovementOperation(
  state: WorkspaceState,
  input: {
    type: 'aporte' | 'resgate';
    amountCents: number;
    description: string;
    date: string;
    occurredAt?: string;
    goalId?: string;
  }
): OperationResult<{ movement: ReserveMovement }> {
  if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
    return { ok: false, error: 'Informe um valor válido maior que zero.' };
  }
  if (!isValidISODate(input.date)) {
    return { ok: false, error: 'Informe uma data válida.' };
  }
  const timeRes = normalizeOccurredAt(input.occurredAt);
  if (!timeRes.ok) {
    return { ok: false, error: timeRes.error };
  }

  const description =
    input.description.trim() ||
    (input.type === 'aporte' ? 'Aporte na Reserva' : 'Resgate da Reserva');

  const nowIso = new Date().toISOString();
  const totalReserve = calculateReserveBalanceCents(state.reserveMovements);
  const consistency = analyzeReserveGoalConsistency(state);

  const existingIds = collectAllWorkspaceIds(state);
  let nextGoals = [...state.goals];
  let nextAllocations = [...(state.goalAllocations ?? [])];
  const movId = makeUniqueId('res', existingIds);

  if (input.goalId) {
    const goal = state.goals.find((g) => g.id === input.goalId);
    if (!goal) {
      return { ok: false, error: 'Meta financeira vinculada não encontrada.' };
    }
    if (goal.isArchived) {
      return { ok: false, error: 'Metas arquivadas não podem receber movimentações vinculadas.' };
    }
    if (input.type === 'resgate') {
      if (input.amountCents > goal.savedCents) {
        return {
          ok: false,
          error: 'Saldo insuficiente nesta meta para realizar o resgate solicitado.',
        };
      }
      if (input.amountCents > totalReserve) {
        return {
          ok: false,
          error: 'Saldo insuficiente na reserva total para efetuar o resgate.',
        };
      }
      nextGoals = nextGoals.map((g) =>
        g.id === goal.id ? { ...g, savedCents: g.savedCents - input.amountCents } : g
      );
      nextAllocations.unshift({
        id: makeUniqueId('alloc', existingIds),
        goalId: goal.id,
        type: 'resgate',
        amountCents: input.amountCents,
        date: input.date,
        occurredAt: timeRes.value,
        description,
        reserveMovementId: movId,
        createdAt: nowIso,
      });
    } else {
      nextGoals = nextGoals.map((g) =>
        g.id === goal.id ? { ...g, savedCents: g.savedCents + input.amountCents } : g
      );
      nextAllocations.unshift({
        id: makeUniqueId('alloc', existingIds),
        goalId: goal.id,
        type: 'aporte_reserva',
        amountCents: input.amountCents,
        date: input.date,
        occurredAt: timeRes.value,
        description,
        reserveMovementId: movId,
        createdAt: nowIso,
      });
    }
  } else if (input.type === 'resgate') {
    if (input.amountCents > totalReserve) {
      return {
        ok: false,
        error: 'Saldo insuficiente na reserva para realizar este resgate.',
      };
    }
    if (
      state.goals.some((g) => !g.isArchived) &&
      consistency.unallocatedReserveCents >= 0 &&
      input.amountCents > consistency.unallocatedReserveCents
    ) {
      return {
        ok: false,
        error:
          'Parte do saldo da reserva está alocada em metas. Resgate pela meta ou devolva saldo dela para a reserva livre antes de resgatar para o teto.',
      };
    }
  }

  const movement: ReserveMovement = {
    id: movId,
    type: input.type,
    amountCents: input.amountCents,
    description,
    date: input.date,
    occurredAt: timeRes.value,
    goalId: input.goalId,
    createdAt: nowIso,
  };

  return {
    ok: true,
    movement,
    state: {
      ...state,
      isDemoData: false,
      reserveMovements: [movement, ...state.reserveMovements],
      goals: nextGoals,
      goalAllocations: nextAllocations,
    },
  };
}

export function reverseReserveMovementOperation(
  state: WorkspaceState,
  movementId: string,
  reversalDate: string = getTodayISO(),
  reason = 'Estorno de movimentação da reserva'
): OperationResult<{ reversalMovement: ReserveMovement }> {
  if (!isValidISODate(reversalDate)) {
    return { ok: false, error: 'Data do estorno da reserva inválida.' };
  }

  const mov = state.reserveMovements.find((m) => m.id === movementId);
  if (!mov) {
    return { ok: false, error: 'Movimentação da reserva não encontrada.' };
  }
  if (mov.status === 'cancelado' || mov.reversedById) {
    return { ok: false, error: 'Esta movimentação da reserva já foi estornada ou cancelada.' };
  }
  if (mov.isReversal) {
    return { ok: false, error: 'Não é possível estornar um registro de estorno da reserva.' };
  }
  if (
    state.reserveMovements.some((m) => m.isReversal && m.relatedMovementId === mov.id)
  ) {
    return { ok: false, error: 'Já existe um estorno vinculado a esta movimentação da reserva.' };
  }

  const simulatedCancelledMovements = state.reserveMovements.map((m) =>
    m.id === mov.id ? { ...m, status: 'cancelado' as const } : m
  );
  const nextTotalReserve = calculateReserveBalanceCents(simulatedCancelledMovements);
  if (nextTotalReserve < 0) {
    return {
      ok: false,
      error: 'Não é possível estornar este aporte pois deixaria o saldo da reserva negativo.',
    };
  }

  const existingIds = collectAllWorkspaceIds(state);
  const nowIso = new Date().toISOString();
  const reversalId = makeUniqueId('res_rev', existingIds);

  const existingAllocForMov = (state.goalAllocations ?? []).find(
    (a) => a.reserveMovementId === mov.id
  );
  const linkedGoalId = mov.goalId ?? existingAllocForMov?.goalId;

  let nextGoals = [...state.goals];
  const nextAllocations = [...(state.goalAllocations ?? [])];

  if (linkedGoalId) {
    const linkedGoal = nextGoals.find((g) => g.id === linkedGoalId);
    if (linkedGoal) {
      if (linkedGoal.isArchived) {
        return {
          ok: false,
          error:
            'Esta movimentação pertence a uma meta arquivada e não pode ser estornada diretamente pelo fluxo comum. Utilize a correção administrativa explícita para ajustar a reserva livre sem reativar a meta.',
        };
      }
      const nextSaved =
        mov.type === 'aporte'
          ? linkedGoal.savedCents - mov.amountCents
          : linkedGoal.savedCents + mov.amountCents;

      if (nextSaved < 0) {
        return {
          ok: false,
          error:
            'Não é possível estornar este aporte porque parte do valor já foi utilizada ou transferida nesta meta.',
        };
      }

      nextGoals = nextGoals.map((g) =>
        g.id === linkedGoal.id ? { ...g, savedCents: nextSaved } : g
      );

      // Preserva a alocação original e registra uma alocação corretiva para manter o ledger auditável
      nextAllocations.unshift({
        id: makeUniqueId('alloc_rev', existingIds),
        goalId: linkedGoal.id,
        type: mov.type === 'aporte' ? 'resgate' : 'aporte_reserva',
        amountCents: mov.amountCents,
        date: reversalDate,
        occurredAt: mov.occurredAt,
        description: `Estorno (${reason}): ${mov.description}`,
        reserveMovementId: reversalId,
        createdAt: nowIso,
      });
    }
  }

  const nextAllocatedTotal = nextGoals.reduce(
    (acc, g) => acc + (g.isArchived ? 0 : g.savedCents),
    0
  );
  if (nextAllocatedTotal > nextTotalReserve) {
    return {
      ok: false,
      error:
        'Não é possível estornar este aporte porque o restante da reserva não cobriria o total já alocado em metas.',
    };
  }

  const reversalMovement: ReserveMovement = {
    id: reversalId,
    type: mov.type === 'aporte' ? 'resgate' : 'aporte',
    amountCents: mov.amountCents,
    date: reversalDate,
    occurredAt: mov.occurredAt,
    description: `Estorno: ${mov.description}`,
    goalId: linkedGoalId,
    status: 'cancelado',
    isReversal: true,
    relatedMovementId: mov.id,
    createdAt: nowIso,
  };

  const nextReserveMovements: ReserveMovement[] = [
    reversalMovement,
    ...state.reserveMovements.map((m) =>
      m.id === mov.id ? { ...m, status: 'cancelado' as const, reversedById: reversalId } : m
    ),
  ];

  return {
    ok: true,
    reversalMovement,
    state: {
      ...state,
      isDemoData: false,
      reserveMovements: nextReserveMovements,
      goals: nextGoals,
      goalAllocations: nextAllocations,
    },
  };
}

/**
 * Operação administrativa explícita para corrigir movimentação histórica da reserva
 * vinculada a uma meta já arquivada:
 * - Mantém a meta arquivada (isArchived = true, savedCents = 0) sem reativação automática;
 * - Preserva integralmente a movimentação original e as alocações originais da meta;
 * - Registra movimentação corretiva vinculada à original e ajusta a reserva total/livre;
 * - Bloqueia se não houver confirmação explícita (`confirmed: true`), saldo negativo ou metas ativas descobertas.
 */
export function correctArchivedGoalReserveMovementOperation(
  state: WorkspaceState,
  movementId: string,
  options: {
    confirmed?: boolean;
    correctionDate?: string;
    reason?: string;
  } = {}
): OperationResult<{ correctiveMovement: ReserveMovement }> {
  const correctionDate = options.correctionDate ?? getTodayISO();
  if (!isValidISODate(correctionDate)) {
    return { ok: false, error: 'Data da correção administrativa inválida.' };
  }

  const mov = state.reserveMovements.find((m) => m.id === movementId);
  if (!mov) {
    return { ok: false, error: 'Movimentação da reserva não encontrada.' };
  }
  if (mov.status === 'cancelado' || mov.reversedById) {
    return { ok: false, error: 'Esta movimentação da reserva já foi estornada ou cancelada.' };
  }
  if (mov.isReversal) {
    return { ok: false, error: 'Não é possível corrigir um registro de estorno da reserva.' };
  }
  if (
    state.reserveMovements.some((m) => m.isReversal && m.relatedMovementId === mov.id)
  ) {
    return { ok: false, error: 'Já existe um registro corretivo vinculado a esta movimentação.' };
  }

  const existingAllocForMov = (state.goalAllocations ?? []).find(
    (a) => a.reserveMovementId === mov.id
  );
  const linkedGoalId = mov.goalId ?? existingAllocForMov?.goalId;
  const linkedGoal = linkedGoalId ? state.goals.find((g) => g.id === linkedGoalId) : undefined;

  if (!linkedGoal || !linkedGoal.isArchived) {
    return {
      ok: false,
      error:
        'A correção administrativa aplica-se apenas a movimentações vinculadas a metas arquivadas. Para metas ativas, utilize o estorno padrão.',
    };
  }

  if (options.confirmed !== true) {
    return {
      ok: false,
      error:
        'A correção de movimentação vinculada a meta arquivada exige confirmação administrativa explícita (confirmed: true), pois ajustará a reserva livre mantendo a meta arquivada e seu histórico original intacto.',
    };
  }

  const simulatedCancelledMovements = state.reserveMovements.map((m) =>
    m.id === mov.id ? { ...m, status: 'cancelado' as const } : m
  );
  const nextTotalReserve = calculateReserveBalanceCents(simulatedCancelledMovements);
  if (nextTotalReserve < 0) {
    return {
      ok: false,
      error:
        'Não é possível corrigir este aporte pois deixaria o saldo total da reserva negativo.',
    };
  }

  const nextAllocatedActiveTotal = state.goals.reduce(
    (acc, g) => acc + (g.isArchived ? 0 : g.savedCents),
    0
  );
  if (nextAllocatedActiveTotal > nextTotalReserve) {
    return {
      ok: false,
      error:
        'Não é possível corrigir este aporte porque a reserva restante não cobriria o total atualmente alocado em metas ativas.',
    };
  }

  const existingIds = collectAllWorkspaceIds(state);
  const nowIso = new Date().toISOString();
  const correctiveId = makeUniqueId('res_corr', existingIds);
  const reason = options.reason?.trim() || 'Correção administrativa em meta arquivada';

  const correctiveMovement: ReserveMovement = {
    id: correctiveId,
    type: mov.type === 'aporte' ? 'resgate' : 'aporte',
    amountCents: mov.amountCents,
    date: correctionDate,
    occurredAt: mov.occurredAt,
    description: `Correção administrativa (${reason}): ${mov.description}`,
    goalId: linkedGoal.id,
    status: 'cancelado',
    isReversal: true,
    relatedMovementId: mov.id,
    createdAt: nowIso,
  };

  const nextReserveMovements: ReserveMovement[] = [
    correctiveMovement,
    ...state.reserveMovements.map((m) =>
      m.id === mov.id ? { ...m, status: 'cancelado' as const, reversedById: correctiveId } : m
    ),
  ];

  return {
    ok: true,
    correctiveMovement,
    state: {
      ...state,
      isDemoData: false,
      reserveMovements: nextReserveMovements,
      // Meta arquivada e goalAllocations originais permanecem intactos para auditoria
    },
  };
}

/**
 * Compatibilidade retroativa: converte solicitações de remoção de movimentação da reserva
 * em estorno auditável não destrutivo, preservando registros e vínculos históricos.
 */
export function deleteReserveMovementOperation(
  state: WorkspaceState,
  movementId: string,
  reversalDate: string = getTodayISO()
): OperationResult<{ reversalMovement: ReserveMovement }> {
  return reverseReserveMovementOperation(
    state,
    movementId,
    reversalDate,
    'Cancelamento solicitado na reserva'
  );
}

export function createGoalOperation(
  state: WorkspaceState,
  input: {
    title: string;
    targetCents: number;
    deadlineLabel: string;
    icon: string;
  }
): OperationResult<{ goal: Goal }> {
  const title = input.title.trim();
  if (!title) {
    return { ok: false, error: 'Informe um título para a meta.' };
  }
  if (!Number.isInteger(input.targetCents) || input.targetCents <= 0) {
    return { ok: false, error: 'Informe um valor alvo válido maior que zero.' };
  }

  const existingIds = collectAllWorkspaceIds(state);
  const goal: Goal = {
    id: makeUniqueId('goal', existingIds),
    title,
    targetCents: input.targetCents,
    savedCents: 0,
    deadlineLabel: input.deadlineLabel.trim() || 'Sem prazo definido',
    icon: input.icon || 'flag',
    createdAt: new Date().toISOString(),
  };

  return {
    ok: true,
    goal,
    state: {
      ...state,
      isDemoData: false,
      goals: [goal, ...state.goals],
      goalAllocations: state.goalAllocations ?? [],
    },
  };
}

export function editGoalOperation(
  state: WorkspaceState,
  goalId: string,
  input: {
    title: string;
    targetCents: number;
    deadlineLabel: string;
    icon: string;
  }
): OperationResult<{ goal: Goal }> {
  const existing = state.goals.find((g) => g.id === goalId);
  if (!existing) {
    return { ok: false, error: 'Meta não encontrada.' };
  }
  if (existing.isArchived) {
    return { ok: false, error: 'Metas arquivadas não podem ser editadas.' };
  }
  const title = input.title.trim();
  if (!title) {
    return { ok: false, error: 'Informe um título válido para a meta.' };
  }
  if (!Number.isInteger(input.targetCents) || input.targetCents <= 0) {
    return { ok: false, error: 'O valor alvo deve ser maior que zero.' };
  }

  const updated: Goal = {
    ...existing,
    title,
    targetCents: input.targetCents,
    deadlineLabel: input.deadlineLabel.trim() || 'Sem prazo definido',
    icon: input.icon || existing.icon,
  };

  return {
    ok: true,
    goal: updated,
    state: {
      ...state,
      isDemoData: false,
      goals: state.goals.map((g) => (g.id === goalId ? updated : g)),
    },
  };
}

/**
 * Arquiva uma meta preservando integralmente seu histórico de alocações e vínculos na reserva.
 * Quando houver saldo alocado na meta, devolve o valor para a reserva livre via registro no ledger.
 */
export function deleteGoalOperation(
  state: WorkspaceState,
  goalId: string,
  archiveDate: string = getTodayISO()
): OperationResult<{ returnedToFreeReserveCents: number; archivedGoal: Goal }> {
  if (!isValidISODate(archiveDate)) {
    return { ok: false, error: 'Data de arquivamento inválida.' };
  }

  const target = state.goals.find((g) => g.id === goalId);
  if (!target) {
    return { ok: false, error: 'Meta não encontrada.' };
  }
  if (target.isArchived) {
    return { ok: false, error: 'Esta meta já está arquivada.' };
  }

  const returnedToFreeReserveCents = Math.max(0, target.savedCents);
  const existingIds = collectAllWorkspaceIds(state);
  const nowIso = new Date().toISOString();

  const nextAllocations = [...(state.goalAllocations ?? [])];
  if (returnedToFreeReserveCents > 0) {
    nextAllocations.unshift({
      id: makeUniqueId('alloc_arch', existingIds),
      goalId: target.id,
      type: 'devolucao_reserva',
      amountCents: returnedToFreeReserveCents,
      date: archiveDate,
      description: `Devolução automática para reserva livre ao arquivar "${target.title}"`,
      createdAt: nowIso,
    });
  }

  const archivedGoal: Goal = {
    ...target,
    savedCents: 0,
    isArchived: true,
    archivedAt: nowIso,
  };

  return {
    ok: true,
    returnedToFreeReserveCents,
    archivedGoal,
    state: {
      ...state,
      isDemoData: false,
      goals: state.goals.map((g) => (g.id === goalId ? archivedGoal : g)),
      goalAllocations: nextAllocations,
    },
  };
}

export const archiveGoalOperation = deleteGoalOperation;

export function contributeToGoalOperation(
  state: WorkspaceState,
  input: {
    goalId: string;
    amountCents: number;
    source: 'teto_livre' | 'reserva_livre';
    date?: string;
    occurredAt?: string;
  }
): OperationResult {
  const goal = state.goals.find((g) => g.id === input.goalId);
  if (!goal) {
    return { ok: false, error: 'Meta não encontrada.' };
  }
  if (goal.isArchived) {
    return { ok: false, error: 'Metas arquivadas não podem receber novas contribuições.' };
  }
  if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
    return { ok: false, error: 'Informe um valor de aporte válido maior que zero.' };
  }
  const date = input.date ?? getTodayISO();
  if (!isValidISODate(date)) {
    return { ok: false, error: 'Informe uma data válida.' };
  }
  const timeRes = normalizeOccurredAt(input.occurredAt);
  if (!timeRes.ok) {
    return { ok: false, error: timeRes.error };
  }

  const existingIds = collectAllWorkspaceIds(state);
  const nowIso = new Date().toISOString();
  const consistency = analyzeReserveGoalConsistency(state);

  if (input.source === 'reserva_livre') {
    if (input.amountCents > consistency.unallocatedReserveCents) {
      return {
        ok: false,
        error: `Saldo livre na reserva insuficiente para alocar sem novo aporte. Disponível livre na reserva: R$ ${(
          Math.max(0, consistency.unallocatedReserveCents) / 100
        )
          .toFixed(2)
          .replace('.', ',')}.`,
      };
    }

    const alloc: GoalAllocation = {
      id: makeUniqueId('alloc', existingIds),
      goalId: goal.id,
      type: 'alocacao_livre',
      amountCents: input.amountCents,
      date,
      occurredAt: timeRes.value,
      description: `Alocação da Reserva Livre para ${goal.title}`,
      createdAt: nowIso,
    };

    return {
      ok: true,
      state: {
        ...state,
        isDemoData: false,
        goals: state.goals.map((g) =>
          g.id === goal.id ? { ...g, savedCents: g.savedCents + input.amountCents } : g
        ),
        goalAllocations: [alloc, ...(state.goalAllocations ?? [])],
      },
    };
  }

  // Origem: Teto Livre (cria aporte real na reserva + aloca na meta)
  const movId = makeUniqueId('res_goal', existingIds);
  const movement: ReserveMovement = {
    id: movId,
    type: 'aporte',
    amountCents: input.amountCents,
    date,
    occurredAt: timeRes.value,
    description: `Aporte Meta: ${goal.title}`,
    goalId: goal.id,
    createdAt: nowIso,
  };

  const alloc: GoalAllocation = {
    id: makeUniqueId('alloc', existingIds),
    goalId: goal.id,
    type: 'aporte_reserva',
    amountCents: input.amountCents,
    date,
    occurredAt: timeRes.value,
    description: `Aporte do Teto Livre para ${goal.title}`,
    reserveMovementId: movId,
    createdAt: nowIso,
  };

  return {
    ok: true,
    state: {
      ...state,
      isDemoData: false,
      goals: state.goals.map((g) =>
        g.id === goal.id ? { ...g, savedCents: g.savedCents + input.amountCents } : g
      ),
      reserveMovements: [movement, ...state.reserveMovements],
      goalAllocations: [alloc, ...(state.goalAllocations ?? [])],
    },
  };
}

export function withdrawFromGoalOperation(
  state: WorkspaceState,
  input: {
    goalId: string;
    amountCents: number;
    destination: 'reserva_livre' | 'teto_livre';
    date?: string;
    occurredAt?: string;
  }
): OperationResult {
  const goal = state.goals.find((g) => g.id === input.goalId);
  if (!goal) {
    return { ok: false, error: 'Meta não encontrada.' };
  }
  if (goal.isArchived) {
    return { ok: false, error: 'Metas arquivadas não possuem saldo ativo para retirada.' };
  }
  if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
    return { ok: false, error: 'Informe um valor de retirada válido maior que zero.' };
  }
  if (input.amountCents > goal.savedCents) {
    return { ok: false, error: 'Valor solicitado excede o saldo acumulado nesta meta.' };
  }
  const date = input.date ?? getTodayISO();
  if (!isValidISODate(date)) {
    return { ok: false, error: 'Informe uma data válida.' };
  }
  const timeRes = normalizeOccurredAt(input.occurredAt);
  if (!timeRes.ok) {
    return { ok: false, error: timeRes.error };
  }

  const existingIds = collectAllWorkspaceIds(state);
  const nowIso = new Date().toISOString();

  if (input.destination === 'reserva_livre') {
    const alloc: GoalAllocation = {
      id: makeUniqueId('alloc', existingIds),
      goalId: goal.id,
      type: 'devolucao_reserva',
      amountCents: input.amountCents,
      date,
      occurredAt: timeRes.value,
      description: `Devolução de "${goal.title}" para Reserva Livre`,
      createdAt: nowIso,
    };

    return {
      ok: true,
      state: {
        ...state,
        isDemoData: false,
        goals: state.goals.map((g) =>
          g.id === goal.id ? { ...g, savedCents: g.savedCents - input.amountCents } : g
        ),
        goalAllocations: [alloc, ...(state.goalAllocations ?? [])],
      },
    };
  }

  // Destino: Teto Livre (resgata da reserva total também)
  const totalReserve = calculateReserveBalanceCents(state.reserveMovements);
  if (input.amountCents > totalReserve) {
    return {
      ok: false,
      error: 'Saldo insuficiente na reserva total para resgatar para o teto livre.',
    };
  }

  const movId = makeUniqueId('res_goal', existingIds);
  const movement: ReserveMovement = {
    id: movId,
    type: 'resgate',
    amountCents: input.amountCents,
    date,
    occurredAt: timeRes.value,
    description: `Resgate Meta: ${goal.title}`,
    goalId: goal.id,
    createdAt: nowIso,
  };

  const alloc: GoalAllocation = {
    id: makeUniqueId('alloc', existingIds),
    goalId: goal.id,
    type: 'resgate',
    amountCents: input.amountCents,
    date,
    occurredAt: timeRes.value,
    description: `Resgate de "${goal.title}" para o Teto Livre`,
    reserveMovementId: movId,
    createdAt: nowIso,
  };

  return {
    ok: true,
    state: {
      ...state,
      isDemoData: false,
      goals: state.goals.map((g) =>
        g.id === goal.id ? { ...g, savedCents: g.savedCents - input.amountCents } : g
      ),
      reserveMovements: [movement, ...state.reserveMovements],
      goalAllocations: [alloc, ...(state.goalAllocations ?? [])],
    },
  };
}

export function transferBetweenGoalsOperation(
  state: WorkspaceState,
  input: {
    fromGoalId: string;
    toGoalId: string;
    amountCents: number;
    date?: string;
    occurredAt?: string;
  }
): OperationResult {
  if (input.fromGoalId === input.toGoalId) {
    return { ok: false, error: 'Escolha metas diferentes para realizar a transferência.' };
  }
  const fromGoal = state.goals.find((g) => g.id === input.fromGoalId);
  const toGoal = state.goals.find((g) => g.id === input.toGoalId);
  if (!fromGoal || !toGoal) {
    return { ok: false, error: 'Meta de origem ou destino não encontrada.' };
  }
  if (fromGoal.isArchived || toGoal.isArchived) {
    return {
      ok: false,
      error: 'Não é possível realizar transferências envolvendo metas arquivadas.',
    };
  }
  if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
    return { ok: false, error: 'Informe um valor de transferência válido maior que zero.' };
  }
  if (input.amountCents > fromGoal.savedCents) {
    return { ok: false, error: 'Saldo insuficiente na meta de origem para transferir.' };
  }
  const date = input.date ?? getTodayISO();
  if (!isValidISODate(date)) {
    return { ok: false, error: 'Informe uma data válida.' };
  }
  const timeRes = normalizeOccurredAt(input.occurredAt);
  if (!timeRes.ok) {
    return { ok: false, error: timeRes.error };
  }

  const existingIds = collectAllWorkspaceIds(state);
  const nowIso = new Date().toISOString();
  const outAlloc: GoalAllocation = {
    id: makeUniqueId('alloc_out', existingIds),
    goalId: fromGoal.id,
    type: 'transferencia_saida',
    amountCents: input.amountCents,
    date,
    occurredAt: timeRes.value,
    description: `Transferência para "${toGoal.title}"`,
    relatedGoalId: toGoal.id,
    createdAt: nowIso,
  };
  const inAlloc: GoalAllocation = {
    id: makeUniqueId('alloc_in', existingIds),
    goalId: toGoal.id,
    type: 'transferencia_entrada',
    amountCents: input.amountCents,
    date,
    occurredAt: timeRes.value,
    description: `Transferência recebida de "${fromGoal.title}"`,
    relatedGoalId: fromGoal.id,
    createdAt: nowIso,
  };

  return {
    ok: true,
    state: {
      ...state,
      isDemoData: false,
      goals: state.goals.map((g) => {
        if (g.id === fromGoal.id) return { ...g, savedCents: g.savedCents - input.amountCents };
        if (g.id === toGoal.id) return { ...g, savedCents: g.savedCents + input.amountCents };
        return g;
      }),
      goalAllocations: [inAlloc, outAlloc, ...(state.goalAllocations ?? [])],
    },
  };
}

export interface GoalReconciliationPreviewItem {
  goalId: string;
  title: string;
  currentSavedCents: number;
  proposedSavedCents: number;
  ledgerSumCents: number;
  willAdjustBalance: boolean;
  willCreateLedgerEntry: boolean;
}

export interface GoalReserveReconciliationReport {
  totalReserveCents: number;
  totalAllocatedBeforeCents: number;
  totalAllocatedAfterCents: number;
  orphanMovementsToUnlink: number;
  orphanAllocationsToRemove: number;
  duplicateAllocationsToRemove: number;
  relatedRefsToClearCount: number;
  allocationsToRemoveCount: number;
  movementsToUnlinkCount: number;
  quarantineEntriesToCreateCount: number;
  ledgerEntriesToCreateCount: number;
  balancesToAdjustCount: number;
  preservedAllocationsCount: number;
  willModifyBalances: boolean;
  hasStructuralChanges: boolean;
  requiresConfirmation: boolean;
  goalChanges: GoalReconciliationPreviewItem[];
}

export function getReconciliationQuarantineEntries(
  state: WorkspaceState
): ReconciliationQuarantineEntry[] {
  return state.reconciliationQuarantine ?? [];
}

/**
 * Calcula previamente uma proposta determinística de conciliação entre Reserva e Metas:
 * - Independe da ordem do array `state.goals` (distribuição proporcional + desempate canônico por `goal.id`).
 * - Preserva histórico válido e isola registros inválidos/duplicados em quarentena auditável sem criar dinheiro.
 */
export function previewGoalReserveReconciliation(
  state: WorkspaceState
): GoalReserveReconciliationReport {
  const goalIds = new Set(state.goals.map((g) => g.id));
  const totalReserveCents = Math.max(0, calculateReserveBalanceCents(state.reserveMovements));

  let orphanMovementsToUnlink = 0;
  for (const m of state.reserveMovements) {
    if (m.goalId && !goalIds.has(m.goalId)) {
      orphanMovementsToUnlink += 1;
    }
  }

  const seenAllocIds = new Set<string>();
  const validAllocations: GoalAllocation[] = [];
  let orphanAllocationsToRemove = 0;
  let duplicateAllocationsToRemove = 0;
  let relatedRefsToClearCount = 0;

  for (const alloc of state.goalAllocations ?? []) {
    if (seenAllocIds.has(alloc.id)) {
      duplicateAllocationsToRemove += 1;
      continue;
    }
    if (!goalIds.has(alloc.goalId)) {
      orphanAllocationsToRemove += 1;
      continue;
    }
    if (alloc.relatedGoalId && !goalIds.has(alloc.relatedGoalId)) {
      relatedRefsToClearCount += 1;
    }
    seenAllocIds.add(alloc.id);
    validAllocations.push(alloc);
  }

  const activeGoals = state.goals.filter((g) => !g.isArchived);
  const activeAllocatedBeforeCents = activeGoals.reduce(
    (acc, g) => acc + Math.max(0, g.savedCents),
    0
  );
  const totalAllocatedBeforeCents = state.goals.reduce(
    (acc, g) => acc + Math.max(0, g.savedCents),
    0
  );

  // Distribuição proporcional determinística entre metas ativas (metas arquivadas ficam zeradas)
  const proposedSavedByGoalId = new Map<string, number>();
  for (const goal of state.goals) {
    if (goal.isArchived) {
      proposedSavedByGoalId.set(goal.id, 0);
    }
  }

  if (activeAllocatedBeforeCents <= totalReserveCents) {
    for (const goal of activeGoals) {
      proposedSavedByGoalId.set(goal.id, Math.max(0, goal.savedCents));
    }
  } else if (totalReserveCents === 0) {
    for (const goal of activeGoals) {
      proposedSavedByGoalId.set(goal.id, 0);
    }
  } else {
    const shares = [...activeGoals]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((goal) => {
        const current = Math.max(0, goal.savedCents);
        const scaledNumerator = BigInt(current) * BigInt(totalReserveCents);
        const denom = BigInt(activeAllocatedBeforeCents);
        const floorVal = Number(scaledNumerator / denom);
        const remainderVal = scaledNumerator % denom;
        return {
          goalId: goal.id,
          current,
          floorVal,
          remainderVal,
        };
      });

    let remainingCents =
      totalReserveCents - shares.reduce((acc, item) => acc + item.floorVal, 0);

    // Maior resto fracionário primeiro; desempate determinístico por saldo original DESC e id ASC
    const remainderOrder = [...shares].sort((a, b) => {
      if (a.remainderVal !== b.remainderVal) {
        return a.remainderVal > b.remainderVal ? -1 : 1;
      }
      if (a.current !== b.current) {
        return b.current - a.current;
      }
      return a.goalId.localeCompare(b.goalId);
    });

    for (const share of shares) {
      proposedSavedByGoalId.set(share.goalId, share.floorVal);
    }
    for (const item of remainderOrder) {
      if (remainingCents <= 0) break;
      const cur = proposedSavedByGoalId.get(item.goalId) ?? 0;
      if (cur < item.current) {
        proposedSavedByGoalId.set(item.goalId, cur + 1);
        remainingCents -= 1;
      }
    }
  }

  const goalChanges: GoalReconciliationPreviewItem[] = state.goals.map((goal) => {
    const proposedSavedCents = proposedSavedByGoalId.get(goal.id) ?? 0;
    const ledgerSumCents = validAllocations
      .filter((a) => a.goalId === goal.id)
      .reduce((acc, a) => acc + getGoalAllocationSignedCents(a), 0);

    return {
      goalId: goal.id,
      title: goal.title,
      currentSavedCents: goal.savedCents,
      proposedSavedCents,
      ledgerSumCents,
      willAdjustBalance: proposedSavedCents !== goal.savedCents,
      willCreateLedgerEntry: ledgerSumCents !== proposedSavedCents,
    };
  });

  const totalAllocatedAfterCents = goalChanges.reduce(
    (acc, item) => acc + item.proposedSavedCents,
    0
  );
  const balancesToAdjustCount = goalChanges.filter((c) => c.willAdjustBalance).length;
  const ledgerEntriesToCreateCount = goalChanges.filter((c) => c.willCreateLedgerEntry).length;
  const allocationsToRemoveCount = orphanAllocationsToRemove + duplicateAllocationsToRemove;
  const movementsToUnlinkCount = orphanMovementsToUnlink;
  const quarantineEntriesToCreateCount =
    orphanMovementsToUnlink +
    orphanAllocationsToRemove +
    duplicateAllocationsToRemove +
    relatedRefsToClearCount;
  const willModifyBalances = balancesToAdjustCount > 0;
  const hasStructuralChanges = quarantineEntriesToCreateCount > 0;
  const requiresConfirmation =
    willModifyBalances || hasStructuralChanges || ledgerEntriesToCreateCount > 0;

  return {
    totalReserveCents,
    totalAllocatedBeforeCents,
    totalAllocatedAfterCents,
    orphanMovementsToUnlink,
    orphanAllocationsToRemove,
    duplicateAllocationsToRemove,
    relatedRefsToClearCount,
    allocationsToRemoveCount,
    movementsToUnlinkCount,
    quarantineEntriesToCreateCount,
    ledgerEntriesToCreateCount,
    balancesToAdjustCount,
    preservedAllocationsCount: validAllocations.length,
    willModifyBalances,
    hasStructuralChanges,
    requiresConfirmation,
    goalChanges,
  };
}

/**
 * Reconcilia divergências entre Reserva Total, Metas e Ledger de Alocações após confirmação explícita:
 * - `confirmed === true` autoriza qualquer reconciliação (saldos, quarentena de órfãos/duplicados, vínculos e ledger).
 * - `confirmBalanceAdjustment === true` isolado autoriza SOMENTE ajuste proporcional puro de saldos sem alterações estruturais/quarentena.
 * - Registros órfãos, duplicados ou com vínculos inválidos são preservados integralmente em `state.reconciliationQuarantine` (nunca destruídos silenciosamente).
 */
export function reconcileGoalReserveLedgerOperation(
  state: WorkspaceState,
  referenceDate: string = getTodayISO(),
  options?: { confirmed?: boolean; confirmBalanceAdjustment?: boolean }
): OperationResult<{
  adjustedGoalsCount: number;
  quarantinedCount: number;
  quarantinedEntries: ReconciliationQuarantineEntry[];
  report: GoalReserveReconciliationReport;
}> {
  if (!isValidISODate(referenceDate)) {
    return { ok: false, error: 'Data de referência inválida para conciliação.' };
  }

  const report = previewGoalReserveReconciliation(state);

  if (options?.confirmed === false) {
    return {
      ok: false,
      error:
        'Conciliação cancelada: a confirmação explícita foi recusada (confirmed: false). O estado original foi preservado sem alterações.',
    };
  }

  if (report.requiresConfirmation) {
    const isGeneralConfirmed = options?.confirmed === true;
    const isPureBalanceAdjustment =
      report.willModifyBalances && !report.hasStructuralChanges;
    const isBalanceAdjustmentConfirmed =
      isPureBalanceAdjustment && options?.confirmBalanceAdjustment === true;

    if (!isGeneralConfirmed && !isBalanceAdjustmentConfirmed) {
      if (report.hasStructuralChanges && options?.confirmBalanceAdjustment === true) {
        return {
          ok: false,
          error:
            'A opção confirmBalanceAdjustment autoriza somente ajuste de saldos e não pode autorizar quarentena de alocações órfãs/duplicadas ou alteração de vínculos históricos. Confirme explicitamente com confirmed: true.',
        };
      }
      if (!report.willModifyBalances && options?.confirmBalanceAdjustment === true) {
        return {
          ok: false,
          error:
            'Esta conciliação altera vínculos ou gera ajustes no histórico de alocações sem reduzir saldos. Confirme explicitamente com confirmed: true.',
        };
      }
      return {
        ok: false,
        error: report.willModifyBalances
          ? 'A conciliação reduzirá o saldo alocado nas metas para respeitar o saldo real da reserva. Revise a prévia e confirme explicitamente antes de aplicar.'
          : 'A conciliação isolará registros órfãos/duplicados em quarentena auditável, corrigirá vínculos inválidos ou gerará lançamentos de ajuste. Revise a prévia e confirme explicitamente com confirmed: true.',
      };
    }
  }

  const goalIds = new Set(state.goals.map((g) => g.id));
  const existingIds = collectAllWorkspaceIds(state);
  const nowIso = new Date().toISOString();
  const newQuarantineEntries: ReconciliationQuarantineEntry[] = [];

  // Preserva movimentação com goalId órfão em quarentena antes de limpar vínculo operacional
  const cleanedMovements = state.reserveMovements.map((m) => {
    if (m.goalId && !goalIds.has(m.goalId)) {
      newQuarantineEntries.push({
        id: makeUniqueId('quar_mov', existingIds),
        kind: 'reserve_movement_goal_orphan',
        originalRecordId: m.id,
        correctedRecordId: m.id,
        reason: `Movimentação da reserva vinculada a meta inexistente (${m.goalId}); vínculo removido operacionalmente mantendo o valor único na reserva.`,
        identifiedAt: referenceDate,
        reconciledAt: nowIso,
        goalId: m.goalId,
        reserveMovementId: m.id,
        amountCents: m.amountCents,
        snapshot: { ...m },
      });
      return { ...m, goalId: undefined };
    }
    return m;
  });

  const keptAllocById = new Map<string, GoalAllocation>();
  const cleanedAllocations: GoalAllocation[] = [];
  for (const alloc of state.goalAllocations ?? []) {
    if (!goalIds.has(alloc.goalId)) {
      newQuarantineEntries.push({
        id: makeUniqueId('quar_alloc', existingIds),
        kind: 'goal_allocation_orphan',
        originalRecordId: alloc.id,
        reason: `Alocação de meta referencia meta inexistente (${alloc.goalId}); isolada em quarentena sem contabilizar em saldos.`,
        identifiedAt: referenceDate,
        reconciledAt: nowIso,
        goalId: alloc.goalId,
        relatedGoalId: alloc.relatedGoalId,
        reserveMovementId: alloc.reserveMovementId,
        amountCents: alloc.amountCents,
        snapshot: { ...alloc },
      });
      continue;
    }

    const existingKept = keptAllocById.get(alloc.id);
    if (existingKept) {
      newQuarantineEntries.push({
        id: makeUniqueId('quar_dup', existingIds),
        kind: 'goal_allocation_duplicate',
        originalRecordId: alloc.id,
        correctedRecordId: existingKept.id,
        reason: `Alocação duplicada com ID "${alloc.id}"; cópia excedente isolada em quarentena para impedir dupla contabilização.`,
        identifiedAt: referenceDate,
        reconciledAt: nowIso,
        goalId: alloc.goalId,
        relatedGoalId: alloc.relatedGoalId,
        reserveMovementId: alloc.reserveMovementId,
        amountCents: alloc.amountCents,
        snapshot: { ...alloc },
      });
      continue;
    }

    let operationalAlloc = alloc;
    if (alloc.relatedGoalId && !goalIds.has(alloc.relatedGoalId)) {
      operationalAlloc = { ...alloc, relatedGoalId: undefined };
      newQuarantineEntries.push({
        id: makeUniqueId('quar_ref', existingIds),
        kind: 'goal_allocation_related_goal_orphan',
        originalRecordId: alloc.id,
        correctedRecordId: operationalAlloc.id,
        reason: `Alocação referenciava meta relacionada inexistente (${alloc.relatedGoalId}); referência cruzada original preservada para auditoria.`,
        identifiedAt: referenceDate,
        reconciledAt: nowIso,
        goalId: alloc.goalId,
        relatedGoalId: alloc.relatedGoalId,
        reserveMovementId: alloc.reserveMovementId,
        amountCents: alloc.amountCents,
        snapshot: { ...alloc },
      });
    }

    keptAllocById.set(operationalAlloc.id, operationalAlloc);
    cleanedAllocations.push(operationalAlloc);
  }

  const proposedByGoalId = new Map(
    report.goalChanges.map((item) => [item.goalId, item.proposedSavedCents])
  );

  let adjustedGoalsCount = 0;
  const nextGoals: Goal[] = [];
  const nextAllocations = [...cleanedAllocations];

  for (const goal of state.goals) {
    const allowedSaved =
      proposedByGoalId.get(goal.id) ?? (goal.isArchived ? 0 : Math.max(0, goal.savedCents));
    if (allowedSaved !== goal.savedCents) {
      adjustedGoalsCount += 1;
    }

    const ledgerSum = nextAllocations
      .filter((a) => a.goalId === goal.id)
      .reduce((acc, a) => acc + getGoalAllocationSignedCents(a), 0);

    if (ledgerSum !== allowedSaved) {
      const diff = allowedSaved - ledgerSum;
      if (diff > 0) {
        nextAllocations.push({
          id: makeUniqueId('alloc_mig', existingIds),
          goalId: goal.id,
          type: 'ajuste_migracao',
          amountCents: diff,
          date: referenceDate,
          description: `Conciliação de saldo inicial da meta "${goal.title}"`,
          createdAt: nowIso,
        });
      } else {
        nextAllocations.push({
          id: makeUniqueId('alloc_mig', existingIds),
          goalId: goal.id,
          type: 'devolucao_reserva',
          amountCents: Math.abs(diff),
          date: referenceDate,
          description: `Ajuste proporcional de teto da reserva na conciliação de "${goal.title}"`,
          createdAt: nowIso,
        });
      }
      if (allowedSaved === goal.savedCents) {
        adjustedGoalsCount += 1;
      }
    }

    nextGoals.push({ ...goal, savedCents: allowedSaved });
  }

  const nextQuarantine = [
    ...newQuarantineEntries,
    ...(state.reconciliationQuarantine ?? []),
  ];

  return {
    ok: true,
    adjustedGoalsCount,
    quarantinedCount: newQuarantineEntries.length,
    quarantinedEntries: newQuarantineEntries,
    report,
    state: {
      ...state,
      version: Math.max(state.version, 3),
      isDemoData: false,
      reserveMovements: cleanedMovements,
      goals: nextGoals,
      goalAllocations: nextAllocations,
      reconciliationQuarantine: nextQuarantine,
    },
  };
}

export function updateReserveTargetOperation(
  state: WorkspaceState,
  targetCents: number
): OperationResult {
  if (!Number.isInteger(targetCents) || targetCents <= 0) {
    return { ok: false, error: 'A meta da reserva deve ser maior que zero.' };
  }
  return {
    ok: true,
    state: {
      ...state,
      isDemoData: false,
      profile: {
        ...state.profile,
        emergencyReserveTargetCents: targetCents,
      },
    },
  };
}

export function updateCycleClosingDayOperation(
  state: WorkspaceState,
  closingDay: number
): OperationResult {
  if (!Number.isInteger(closingDay) || closingDay < 0 || closingDay > 28) {
    return { ok: false, error: 'O dia de fechamento do ciclo deve estar entre 0 e 28.' };
  }
  return {
    ok: true,
    state: {
      ...state,
      settings: {
        ...state.settings,
        cycleClosingDay: closingDay,
      },
    },
  };
}

export function selectPlanOperation(
  state: WorkspaceState,
  plan: PlanTier
): OperationResult {
  return {
    ok: true,
    state: {
      ...state,
      profile: {
        ...state.profile,
        plan,
      },
    },
  };
}

export function updateProfileInfoOperation(
  state: WorkspaceState,
  input: {
    name: string;
    roleLabel: string;
    emergencyReserveTargetCents: number;
  }
): OperationResult {
  const name = input.name.trim();
  if (name.length < 2) {
    return { ok: false, error: 'Informe seu nome completo (mínimo 2 caracteres).' };
  }
  if (
    !Number.isInteger(input.emergencyReserveTargetCents) ||
    input.emergencyReserveTargetCents <= 0
  ) {
    return { ok: false, error: 'A meta da reserva de emergência deve ser maior que zero.' };
  }

  return {
    ok: true,
    state: {
      ...state,
      isDemoData: false,
      profile: {
        ...state.profile,
        name,
        roleLabel: input.roleLabel.trim() || 'Orçamento Pessoal',
        emergencyReserveTargetCents: input.emergencyReserveTargetCents,
      },
    },
  };
}

export function togglePreferenceOperation(
  state: WorkspaceState,
  pref: keyof Pick<BudgetProfile, 'proactiveAlerts' | 'biometricLock'>,
  value: boolean
): OperationResult {
  return {
    ok: true,
    state: {
      ...state,
      profile: {
        ...state.profile,
        [pref]: value,
      },
    },
  };
}

export function addCategoryOperation(
  state: WorkspaceState,
  input: {
    name: string;
    type: TransactionType | 'ambos';
    color: string;
    icon: string;
  }
): OperationResult<{ category: Category }> {
  const name = input.name.trim();
  if (name.length < 2) {
    return { ok: false, error: 'Informe o nome da categoria (mínimo 2 caracteres).' };
  }
  if (state.categories.some((c) => c.name.toLowerCase() === name.toLowerCase())) {
    return { ok: false, error: 'Já existe uma categoria com esse nome.' };
  }

  const existingIds = collectAllWorkspaceIds(state);
  const category: Category = {
    id: makeUniqueId('cat', existingIds),
    name,
    type: input.type,
    color: input.color,
    icon: input.icon || 'label',
    isDefault: false,
  };

  return {
    ok: true,
    category,
    state: {
      ...state,
      isDemoData: false,
      categories: [...state.categories, category],
    },
  };
}

export function removeCategoryOperation(
  state: WorkspaceState,
  categoryId: string
): OperationResult {
  const target = state.categories.find((c) => c.id === categoryId);
  if (!target) {
    return { ok: false, error: 'Categoria não encontrada.' };
  }
  if (target.isDefault) {
    return { ok: false, error: 'Categorias padrão do sistema não podem ser removidas.' };
  }

  const fallbackCat =
    state.categories.find((c) => c.id === 'cat-outros' && c.id !== categoryId)?.id ??
    state.categories.find((c) => c.id !== categoryId)?.id;

  if (!fallbackCat) {
    return { ok: false, error: 'É necessário manter pelo menos uma categoria ativa.' };
  }

  return {
    ok: true,
    state: {
      ...state,
      isDemoData: false,
      categories: state.categories.filter((c) => c.id !== categoryId),
      transactions: state.transactions.map((tx) =>
        tx.categoryId === categoryId ? { ...tx, categoryId: fallbackCat } : tx
      ),
      recurringRules: state.recurringRules.map((rule) =>
        rule.categoryId === categoryId ? { ...rule, categoryId: fallbackCat } : rule
      ),
    },
  };
}

export type ReverseBudgetField =
  | 'monthlyNetIncomeCents'
  | 'monthlyFixedExpensesCents'
  | 'monthlyReserveGoalCents';

export function updateReverseBudgetFieldOperation(
  state: WorkspaceState,
  input: {
    field: ReverseBudgetField;
    valueCents: number;
    periodStart: string;
    periodEnd: string;
    referenceDate: string;
  }
): OperationResult {
  const { field, valueCents, periodStart, periodEnd, referenceDate } = input;
  if (!Number.isInteger(valueCents) || valueCents < 0) {
    return { ok: false, error: 'Informe um valor inteiro igual ou maior que zero.' };
  }
  if (!isValidISODate(periodStart) || !isValidISODate(periodEnd) || !isValidISODate(referenceDate)) {
    return { ok: false, error: 'Datas do ciclo inválidas para atualizar o orçamento.' };
  }

  const existingIds = collectAllWorkspaceIds(state);
  const nowIso = new Date().toISOString();
  const horizon = addMonthsISO(periodEnd, 1);
  const expanded = expandTransactionsThroughDate(state, horizon, periodStart);

  if (field === 'monthlyNetIncomeCents') {
    const periodRevenues = expanded.filter(
      (tx) =>
        tx.type === 'receita' &&
        tx.status !== 'cancelado' &&
        !tx.isReversal &&
        tx.date >= periodStart &&
        tx.date <= periodEnd
    );

    const primaryRevenue =
      periodRevenues.find(
        (tx) =>
          tx.recurrenceRuleId === 'rec-bolsa-lucas' ||
          tx.recurrenceRuleId === 'rec-sal-bia' ||
          tx.id.startsWith('profile-income-')
      ) ?? [...periodRevenues].sort((a, b) => b.amountCents - a.amountCents)[0];

    const otherRevenuesTotal = periodRevenues
      .filter((tx) => tx.id !== primaryRevenue?.id)
      .reduce((sum, tx) => sum + tx.amountCents, 0);
    const targetPrimaryCents = Math.max(0, valueCents - otherRevenuesTotal);

    let nextTransactions = [...state.transactions];
    let nextRules = [...state.recurringRules];
    let nextSkipped = [...state.skippedOccurrenceKeys];

    if (primaryRevenue) {
      if (primaryRevenue.recurrenceRuleId) {
        nextRules = nextRules.map((rule) =>
          rule.id === primaryRevenue.recurrenceRuleId
            ? { ...rule, amountCents: targetPrimaryCents, active: targetPrimaryCents > 0 }
            : rule
        );
      }
      if (primaryRevenue.isVirtualRecurring && primaryRevenue.occurrenceKey) {
        if (targetPrimaryCents === 0) {
          if (!nextSkipped.includes(primaryRevenue.occurrenceKey)) {
            nextSkipped.push(primaryRevenue.occurrenceKey);
          }
        } else {
          nextTransactions.push({
            ...primaryRevenue,
            id: makeUniqueId(`profile-income-${periodStart}`, existingIds, true),
            amountCents: targetPrimaryCents,
            isVirtualRecurring: false,
          });
        }
      } else if (targetPrimaryCents === 0) {
        nextTransactions = nextTransactions.filter((t) => t.id !== primaryRevenue.id);
      } else {
        nextTransactions = nextTransactions.map((t) =>
          t.id === primaryRevenue.id ? { ...t, amountCents: targetPrimaryCents } : t
        );
      }
    } else if (targetPrimaryCents > 0) {
      nextTransactions.unshift({
        id: makeUniqueId(`profile-income-${periodStart}`, existingIds, true),
        type: 'receita',
        description: 'Renda Líquida Mensal',
        amountCents: targetPrimaryCents,
        date: periodStart <= referenceDate && referenceDate <= periodEnd ? referenceDate : periodStart,
        categoryId: state.categories.some((c) => c.id === 'cat-salario')
          ? 'cat-salario'
          : state.categories[0]?.id ?? 'cat-outros',
        status: 'pago',
        paymentMethodLabel: 'Orçamento Reverso',
        createdAt: nowIso,
      });
    }

    return {
      ok: true,
      state: {
        ...state,
        isDemoData: false,
        transactions: nextTransactions,
        recurringRules: nextRules,
        skippedOccurrenceKeys: nextSkipped,
        profile: {
          ...state.profile,
          monthlyNetIncomeCents: valueCents,
        },
      },
    };
  }

  if (field === 'monthlyFixedExpensesCents') {
    const periodFixed = expanded.filter(
      (tx) =>
        tx.type === 'despesa' &&
        tx.status !== 'cancelado' &&
        !tx.isReversal &&
        tx.date >= periodStart &&
        tx.date <= periodEnd &&
        resolveExpenseBudgetKind(tx, state.categories) === 'fixo'
    );

    let nextTransactions = [...state.transactions];
    let nextRules = [...state.recurringRules];
    let nextSkipped = [...state.skippedOccurrenceKeys];

    if (valueCents === 0) {
      for (const tx of periodFixed) {
        if (tx.isVirtualRecurring && tx.occurrenceKey) {
          if (!nextSkipped.includes(tx.occurrenceKey)) {
            nextSkipped.push(tx.occurrenceKey);
          }
        } else {
          nextTransactions = nextTransactions.filter((item) => item.id !== tx.id);
        }
      }
    } else if (periodFixed.length === 0) {
      nextTransactions.unshift({
        id: makeUniqueId(`profile-fixed-${periodStart}`, existingIds, true),
        type: 'despesa',
        description: 'Compromissos Fixos do Ciclo',
        amountCents: valueCents,
        date: periodStart <= referenceDate && referenceDate <= periodEnd ? referenceDate : periodStart,
        categoryId: state.categories.some((c) => c.id === 'cat-moradia')
          ? 'cat-moradia'
          : state.categories[0]?.id ?? 'cat-outros',
        status: 'pago',
        budgetKind: 'fixo',
        paymentMethodLabel: 'Orçamento Reverso',
        createdAt: nowIso,
      });
    } else {
      const materializedFixed: Transaction[] = [];
      for (const tx of periodFixed) {
        if (tx.isVirtualRecurring && tx.occurrenceKey) {
          const mat: Transaction = {
            ...tx,
            id: makeUniqueId('tx_fixed_mat', existingIds),
            isVirtualRecurring: false,
          };
          nextTransactions.push(mat);
          materializedFixed.push(mat);
        } else {
          materializedFixed.push(tx);
        }
      }

      const currentFixedSum = materializedFixed.reduce((acc, t) => acc + t.amountCents, 0);
      if (currentFixedSum <= 0) {
        const target = materializedFixed[0];
        nextTransactions = nextTransactions.map((t) =>
          t.id === target.id ? { ...t, amountCents: valueCents } : t
        );
      } else {
        const sorted = [...materializedFixed].sort((a, b) => b.amountCents - a.amountCents);
        let assigned = 0;
        const newAmounts = new Map<string, number>();
        for (let i = 1; i < sorted.length; i++) {
          const item = sorted[i];
          const scaled = Math.max(1, Math.round((item.amountCents / currentFixedSum) * valueCents));
          newAmounts.set(item.id, scaled);
          assigned += scaled;
        }
        const largestAdjusted = Math.max(0, valueCents - assigned);
        newAmounts.set(sorted[0].id, largestAdjusted);

        nextTransactions = nextTransactions.map((t) => {
          const updated = newAmounts.get(t.id);
          if (updated === undefined) return t;
          return { ...t, amountCents: updated };
        });

        if (sorted.length === 1 && sorted[0].recurrenceRuleId) {
          nextRules = nextRules.map((r) =>
            r.id === sorted[0].recurrenceRuleId ? { ...r, amountCents: valueCents } : r
          );
        }
      }
    }

    return {
      ok: true,
      state: {
        ...state,
        isDemoData: false,
        transactions: nextTransactions,
        recurringRules: nextRules,
        skippedOccurrenceKeys: nextSkipped,
        profile: {
          ...state.profile,
          monthlyFixedExpensesCents: valueCents,
        },
      },
    };
  }

  // monthlyReserveGoalCents
  const periodReserves = state.reserveMovements.filter(
    (m) =>
      m.status !== 'cancelado' &&
      !m.isReversal &&
      m.date >= periodStart &&
      m.date <= periodEnd
  );
  const primaryAporte =
    periodReserves.find(
      (m) =>
        m.type === 'aporte' &&
        !m.goalId &&
        (m.id === 'lucas-res-atual' ||
          m.id === 'bia-res-1' ||
          m.id.startsWith('profile-reserve-'))
    ) ?? periodReserves.find((m) => m.type === 'aporte' && !m.goalId);

  const otherReserveNet = periodReserves
    .filter((m) => m.id !== primaryAporte?.id)
    .reduce((acc, m) => acc + (m.type === 'aporte' ? m.amountCents : -m.amountCents), 0);

  const targetPrimaryAporte = Math.max(0, valueCents - otherReserveNet);
  let nextReserves = [...state.reserveMovements];

  if (primaryAporte) {
    if (targetPrimaryAporte === 0) {
      nextReserves = nextReserves.filter((m) => m.id !== primaryAporte.id);
    } else {
      nextReserves = nextReserves.map((m) =>
        m.id === primaryAporte.id ? { ...m, amountCents: targetPrimaryAporte } : m
      );
    }
  } else if (targetPrimaryAporte > 0) {
    nextReserves.unshift({
      id: makeUniqueId(`profile-reserve-${periodStart}`, existingIds, true),
      type: 'aporte',
      amountCents: targetPrimaryAporte,
      date: periodStart <= referenceDate && referenceDate <= periodEnd ? referenceDate : periodStart,
      description: 'Meta de Reserva Mensal',
      createdAt: nowIso,
    });
  }

  const nextTotalReserve = calculateReserveBalanceCents(nextReserves);
  const totalAllocatedToGoals = state.goals.reduce(
    (acc, g) => acc + (g.isArchived ? 0 : g.savedCents),
    0
  );
  if (nextTotalReserve < 0) {
    return {
      ok: false,
      error: 'Esse ajuste deixaria o saldo acumulado da reserva negativo.',
    };
  }
  if (totalAllocatedToGoals > nextTotalReserve) {
    return {
      ok: false,
      error:
        'Não é possível reduzir a meta de reserva do ciclo abaixo do total já alocado nas suas metas.',
    };
  }

  return {
    ok: true,
    state: {
      ...state,
      isDemoData: false,
      reserveMovements: nextReserves,
      profile: {
        ...state.profile,
        monthlyReserveGoalCents: valueCents,
      },
    },
  };
}
