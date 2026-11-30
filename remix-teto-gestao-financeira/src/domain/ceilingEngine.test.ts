import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeAssistantPrompt,
  analyzeFinancialRisks,
  buildCeilingExplanation,
  calculateCategoryBreakdown,
  calculateDailyCeiling,
  calculateDailyEvolution,
  calculateMicrospendingRadar,
  calculateReserveBalanceCents,
  calculateWeeklyConsumption,
  createReversalPair,
  expandTransactionsThroughDate,
  generateInstallments,
  getIllustrativeCeilingScenario,
  getUpcomingCommitments,
  hasDuplicateTransaction,
  sortTransactions,
  suggestCategoryForDescription,
  truncateCentsPerDay,
} from './ceilingEngine';
import {
  centsToBRL,
  formatDateBR,
  getNextBusinessDayISO,
  isNonBusinessDay,
  parseCurrencyInputToCents,
} from './formatters';
import type { Category, Transaction, WorkspaceState } from './types';

function makeEmptyState(): WorkspaceState {
  return {
    version: 2,
    isDemoData: false,
    transactions: [],
    recurringRules: [],
    skippedOccurrenceKeys: [],
    categories: [
      { id: 'cat-sal', name: 'Salário', type: 'receita', color: '#10B981' },
      { id: 'cat-ali', name: 'Alimentação', type: 'despesa', color: '#E53935' },
      { id: 'cat-mor', name: 'Moradia', type: 'despesa', color: '#F59E0B' },
      { id: 'cat-tra', name: 'Transporte', type: 'despesa', color: '#3B82F6' },
    ],
    reserveMovements: [],
    goals: [],
    profile: {
      name: 'Teste',
      roleLabel: 'Usuário',
      email: 'teste@teto.app',
      monthlyNetIncomeCents: 180000,
      monthlyFixedExpensesCents: 80000,
      monthlyReserveGoalCents: 20000,
      emergencyReserveTargetCents: 540000,
      plan: 'free',
      proactiveAlerts: true,
      biometricLock: false,
      level: 1,
    },
    settings: { cycleClosingDay: 0 },
  };
}

test('truncamento do teto diário nunca arredonda para cima', () => {
  assert.equal(truncateCentsPerDay(10000, 3), 3333);
  assert.equal(truncateCentsPerDay(20000, 3), 6666);
  assert.equal(truncateCentsPerDay(-5000, 10), 0);
  assert.equal(truncateCentsPerDay(0, 10), 0);
});

test('cálculo do teto inclui o dia atual e trata saldo insuficiente como R$ 0,00', () => {
  const state = makeEmptyState();
  state.transactions.push(
    {
      id: 't1',
      type: 'receita',
      description: 'Salário',
      amountCents: 300000,
      date: '2026-11-05',
      categoryId: 'cat-sal',
      status: 'pago',
      createdAt: '2026-11-05T10:00:00Z',
    },
    {
      id: 't2',
      type: 'despesa',
      description: 'Aluguel',
      amountCents: 100000,
      date: '2026-11-10',
      categoryId: 'cat-mor',
      status: 'pago',
      budgetKind: 'fixo',
      createdAt: '2026-11-10T10:00:00Z',
    }
  );

  const result = calculateDailyCeiling(state, '2026-11-01', '2026-11-30', '2026-11-21');
  assert.equal(result.remainingDays, 10);
  assert.equal(result.availableToSpendCents, 200000);
  assert.equal(result.dailyCeilingCents, 20000);
  assert.equal(result.isDeficit, false);

  const lastDay = calculateDailyCeiling(state, '2026-11-01', '2026-11-30', '2026-11-30');
  assert.equal(lastDay.remainingDays, 1);
  assert.equal(lastDay.dailyCeilingCents, 200000);

  state.transactions.push({
    id: 't3',
    type: 'despesa',
    description: 'Emergência',
    amountCents: 250000,
    date: '2026-11-21',
    categoryId: 'cat-mor',
    status: 'pago',
    budgetKind: 'livre',
    createdAt: '2026-11-21T10:00:00Z',
  });
  const deficit = calculateDailyCeiling(state, '2026-11-01', '2026-11-30', '2026-11-21');
  assert.equal(deficit.availableToSpendCents, -50000);
  assert.equal(deficit.dailyCeilingCents, 0);
  assert.equal(deficit.isDeficit, true);
  assert.equal(deficit.healthStatus, 'critico');
});

test('alteração retroativa e saldo não utilizado de dias anteriores recalculam o teto seguinte', () => {
  const state = makeEmptyState();
  state.transactions.push({
    id: 'oct-1',
    type: 'receita',
    description: 'Sobra Outubro',
    amountCents: 30000,
    date: '2026-10-25',
    categoryId: 'cat-sal',
    status: 'pago',
    createdAt: '2026-10-25T10:00:00Z',
  });
  state.transactions.push({
    id: 'nov-1',
    type: 'receita',
    description: 'Salário Novembro',
    amountCents: 270000,
    date: '2026-11-01',
    categoryId: 'cat-sal',
    status: 'pago',
    createdAt: '2026-11-01T10:00:00Z',
  });

  const day20 = calculateDailyCeiling(state, '2026-11-01', '2026-11-30', '2026-11-20');
  assert.equal(day20.carryoverBeforePeriodCents, 30000);
  assert.equal(day20.dailyCeilingCents, 27272);

  const day21 = calculateDailyCeiling(state, '2026-11-01', '2026-11-30', '2026-11-21');
  assert.equal(day21.dailyCeilingCents, 30000);
  assert.ok(day21.dailyCarryoverDeltaCents > 0);
});

test('resgate da reserva não é contabilizado como nova receita', () => {
  const state = makeEmptyState();
  state.transactions.push({
    id: 'sal',
    type: 'receita',
    description: 'Salário',
    amountCents: 200000,
    date: '2026-11-05',
    categoryId: 'cat-sal',
    status: 'pago',
    createdAt: '2026-11-05T10:00:00Z',
  });
  state.reserveMovements.push(
    {
      id: 'res-1',
      type: 'aporte',
      amountCents: 50000,
      date: '2026-11-10',
      description: 'Reserva de emergência',
      createdAt: '2026-11-10T10:00:00Z',
    },
    {
      id: 'res-2',
      type: 'resgate',
      amountCents: 20000,
      date: '2026-11-15',
      description: 'Resgate parcial',
      createdAt: '2026-11-15T10:00:00Z',
    }
  );

  assert.equal(calculateReserveBalanceCents(state.reserveMovements), 30000);
  const res = calculateDailyCeiling(state, '2026-11-01', '2026-11-30', '2026-11-21');
  assert.equal(res.periodRevenuesCents, 200000);
  assert.equal(res.availableToSpendCents, 170000);
});

test('parcelamento gera até 48 parcelas com soma exata e bloqueia acima de 48', () => {
  const parcels = generateInstallments({
    description: 'Notebook',
    totalAmountCents: 10000,
    installmentsCount: 3,
    purchaseDate: '2026-11-21',
    firstDueDate: '2026-11-25',
    categoryId: 'cat-mor',
    firstInstallmentPaid: true,
  });

  assert.equal(parcels.length, 3);
  assert.equal(
    parcels.reduce((acc, p) => acc + p.amountCents, 0),
    10000
  );
  assert.equal(parcels[0].status, 'pago');
  assert.equal(parcels[1].status, 'pendente');
  assert.equal(parcels[1].date, '2026-12-25');
  assert.equal(parcels[2].date, '2027-01-25');

  const max48 = generateInstallments({
    description: 'Curso',
    totalAmountCents: 480000,
    installmentsCount: 48,
    purchaseDate: '2026-11-21',
    firstDueDate: '2026-11-25',
    categoryId: 'cat-mor',
    firstInstallmentPaid: false,
  });
  assert.equal(max48.length, 48);

  assert.throws(() => {
    generateInstallments({
      description: 'Inválido',
      totalAmountCents: 490000,
      installmentsCount: 49,
      purchaseDate: '2026-11-21',
      firstDueDate: '2026-11-25',
      categoryId: 'cat-mor',
      firstInstallmentPaid: false,
    });
  }, /48/);
});

test('ordenação respeita data, valor e ordem alfabética nesta sequência', () => {
  const txs: Transaction[] = [
    {
      id: '1',
      type: 'despesa',
      description: 'Zebra',
      amountCents: 5000,
      date: '2026-11-20',
      categoryId: 'cat-ali',
      status: 'pago',
      createdAt: '',
    },
    {
      id: '2',
      type: 'despesa',
      description: 'Abacate',
      amountCents: 5000,
      date: '2026-11-20',
      categoryId: 'cat-ali',
      status: 'pago',
      createdAt: '',
    },
    {
      id: '3',
      type: 'despesa',
      description: 'Mercado',
      amountCents: 12000,
      date: '2026-11-20',
      categoryId: 'cat-ali',
      status: 'pago',
      createdAt: '',
    },
    {
      id: '4',
      type: 'despesa',
      description: 'Café',
      amountCents: 1500,
      date: '2026-11-21',
      categoryId: 'cat-ali',
      status: 'pago',
      createdAt: '',
    },
  ];

  const sorted = sortTransactions(txs);
  assert.deepEqual(
    sorted.map((t) => t.id),
    ['4', '3', '2', '1']
  );
});

test('estorno mantém vínculo com movimentação original e zera impacto', () => {
  const original: Transaction = {
    id: 'orig-1',
    type: 'despesa',
    description: 'Compra duplicada',
    amountCents: 15000,
    date: '2026-11-18',
    categoryId: 'cat-ali',
    status: 'pago',
    createdAt: '2026-11-18T10:00:00Z',
  };

  const { updatedOriginal, reversalEntry } = createReversalPair(original, '2026-11-21', 'Cancelado');
  assert.equal(updatedOriginal.status, 'cancelado');
  assert.equal(updatedOriginal.reversedById, reversalEntry.id);
  assert.equal(reversalEntry.relatedTransactionId, original.id);
  assert.equal(reversalEntry.isReversal, true);

  const state = makeEmptyState();
  state.transactions.push(updatedOriginal, reversalEntry);
  const res = calculateDailyCeiling(state, '2026-11-01', '2026-11-30', '2026-11-21');
  assert.equal(res.periodExpensesCents, 0);
  assert.equal(res.periodRevenuesCents, 0);
});

test('recorrência expande nos períodos correspondentes sem duplicar materializados', () => {
  const state = makeEmptyState();
  state.recurringRules.push({
    id: 'rec-1',
    type: 'despesa',
    description: 'Internet Fibra',
    amountCents: 11990,
    categoryId: 'cat-mor',
    frequency: 'mensal',
    startDate: '2026-10-10',
    defaultStatus: 'pendente',
    active: true,
    createdAt: '2026-10-01T10:00:00Z',
  });
  state.transactions.push({
    id: 'mat-oct',
    type: 'despesa',
    description: 'Internet Fibra',
    amountCents: 11990,
    date: '2026-10-10',
    categoryId: 'cat-mor',
    status: 'pago',
    recurrenceRuleId: 'rec-1',
    occurrenceKey: 'rec-1::2026-10-10',
    createdAt: '2026-10-10T10:00:00Z',
  });

  const expanded = expandTransactionsThroughDate(state, '2026-12-31');
  const internetTxs = expanded.filter((t) => t.recurrenceRuleId === 'rec-1');
  assert.equal(internetTxs.length, 3);
});

test('detecção de duplicidade, dias não úteis, categorias e formatação PT-BR', () => {
  assert.equal(isNonBusinessDay('2026-11-21'), true);
  assert.equal(isNonBusinessDay('2026-11-20'), true);
  assert.equal(getNextBusinessDayISO('2026-11-20'), '2026-11-23');

  assert.equal(parseCurrencyInputToCents('R$ 1.250,99'), 125099);
  assert.equal(parseCurrencyInputToCents('-10,00'), null);
  assert.equal(formatDateBR('2026-11-21'), '21/11/2026');
  assert.ok(centsToBRL(125099).includes('1.250,99'));

  const existing: Transaction[] = [
    {
      id: 'x1',
      type: 'despesa',
      description: 'Café',
      amountCents: 1200,
      date: '2026-11-21',
      categoryId: 'cat-ali',
      status: 'pago',
      createdAt: '',
    },
  ];
  assert.equal(
    hasDuplicateTransaction(existing, {
      type: 'despesa',
      description: '  café ',
      amountCents: 1200,
      date: '2026-11-21',
    }),
    true
  );

  const cats: Category[] = [{ id: 'cat-ali', name: 'Alimentação', type: 'despesa', color: '#D97706' }];
  const breakdown = calculateCategoryBreakdown(existing, cats, 'despesa');
  assert.equal(breakdown.length, 1);
  assert.equal(breakdown[0].totalCents, 1200);
  assert.equal(breakdown[0].percentage, 100);
});

test('sugestão inteligente de categoria, consumo semanal, radar de microgastos e Teto IA calculam com dados reais', () => {
  const state = makeEmptyState();
  assert.equal(
    suggestCategoryForDescription('Café & Padaria Express', state.categories, 'despesa'),
    'cat-ali'
  );
  assert.equal(
    suggestCategoryForDescription('Recarga Uber metrô', state.categories, 'despesa'),
    'cat-tra'
  );

  state.transactions.push(
    {
      id: 'r1',
      type: 'receita',
      description: 'Bolsa de Estágio',
      amountCents: 180000,
      date: '2026-11-05',
      categoryId: 'cat-sal',
      status: 'pago',
      createdAt: '',
    },
    {
      id: 'f1',
      type: 'despesa',
      description: 'Aluguel',
      amountCents: 80000,
      date: '2026-11-10',
      categoryId: 'cat-mor',
      status: 'pago',
      budgetKind: 'fixo',
      createdAt: '',
    },
    {
      id: 'v1',
      type: 'despesa',
      description: 'Café',
      amountCents: 1490,
      date: '2026-11-03',
      categoryId: 'cat-ali',
      status: 'pago',
      budgetKind: 'livre',
      createdAt: '',
    },
    {
      id: 'v2',
      type: 'despesa',
      description: 'Delivery',
      amountCents: 4200,
      date: '2026-11-12',
      categoryId: 'cat-ali',
      status: 'pago',
      budgetKind: 'livre',
      createdAt: '',
    },
    {
      id: 'v3',
      type: 'despesa',
      description: 'Uber',
      amountCents: 25310,
      date: '2026-11-20',
      categoryId: 'cat-tra',
      status: 'pago',
      budgetKind: 'livre',
      createdAt: '',
    }
  );
  state.reserveMovements.push({
    id: 'res-nov',
    type: 'aporte',
    amountCents: 20000,
    date: '2026-11-06',
    description: 'Reserva Mensal',
    createdAt: '',
  });

  const ceiling = calculateDailyCeiling(state, '2026-11-01', '2026-11-30', '2026-11-21');
  assert.equal(ceiling.plannedFreeCeilingCents, 80000);
  assert.equal(ceiling.availableToSpendCents, 49000);
  assert.equal(ceiling.dailyCeilingCents, 4900); // 49000 / 10 dias = 4900

  const weeks = calculateWeeklyConsumption(
    state,
    '2026-11-01',
    '2026-11-30',
    '2026-11-21',
    ceiling.plannedFreeCeilingCents
  );
  assert.ok(weeks.length >= 4);
  assert.equal(weeks[0].spentCents, 1490);

  const radar = calculateMicrospendingRadar(state.transactions, state.categories, ceiling);
  assert.equal(radar.hasEnoughData, true);
  assert.equal(radar.totalVariableCents, 31000);
  assert.ok(radar.items.length >= 2);

  const ai = analyzeAssistantPrompt('Quero pedir uma pizza de R$ 55', ceiling, state, '2026-11-21');
  assert.equal(ai.amountCents, 5500);
  assert.equal(ai.projectedFreeCents, 43500);
  assert.equal(ai.projectedDailyCents, 4350);
});

import { DEMO_ACCOUNTS } from '../data/seedData';
import { getPeriodRangeForReference } from './formatters';
import { hashPasswordWithSalt, validateAndParseBackupJson } from '../storage/repository';

test('diferenciação entre pago, pendente e cancelado no saldo anterior, saldo atual e teto disponível', () => {
  const state = makeEmptyState();
  state.transactions.push(
    // Período anterior (Outubro): R$ 1.000 pago, R$ 500 pendente (não recebido!), R$ 200 despesa pendente (não paga!)
    {
      id: 'oct-paid-rev',
      type: 'receita',
      description: 'Salário Outubro Confirmado',
      amountCents: 100000,
      date: '2026-10-10',
      categoryId: 'cat-sal',
      status: 'pago',
      createdAt: '2026-10-10T10:00:00Z',
    },
    {
      id: 'oct-pend-rev',
      type: 'receita',
      description: 'Reembolso Pendente Outubro',
      amountCents: 50000,
      date: '2026-10-20',
      categoryId: 'cat-sal',
      status: 'pendente',
      createdAt: '2026-10-20T10:00:00Z',
    },
    {
      id: 'oct-pend-exp',
      type: 'despesa',
      description: 'Conta Pendente Outubro',
      amountCents: 20000,
      date: '2026-10-25',
      categoryId: 'cat-mor',
      status: 'pendente',
      createdAt: '2026-10-25T10:00:00Z',
    },
    // Período atual (Novembro): R$ 2.000 pago, R$ 1.500 receita pendente, R$ 400 despesa paga, R$ 300 despesa pendente, R$ 900 cancelada
    {
      id: 'nov-paid-rev',
      type: 'receita',
      description: 'Salário Novembro Confirmado',
      amountCents: 200000,
      date: '2026-11-05',
      categoryId: 'cat-sal',
      status: 'pago',
      createdAt: '2026-11-05T10:00:00Z',
    },
    {
      id: 'nov-pend-rev',
      type: 'receita',
      description: 'Freela a Receber',
      amountCents: 150000,
      date: '2026-11-18',
      categoryId: 'cat-sal',
      status: 'pendente',
      createdAt: '2026-11-18T10:00:00Z',
    },
    {
      id: 'nov-paid-exp',
      type: 'despesa',
      description: 'Supermercado',
      amountCents: 40000,
      date: '2026-11-10',
      categoryId: 'cat-ali',
      status: 'pago',
      budgetKind: 'livre',
      createdAt: '2026-11-10T10:00:00Z',
    },
    {
      id: 'nov-pend-exp',
      type: 'despesa',
      description: 'Parcela Cartão Novembro',
      amountCents: 30000,
      date: '2026-11-28',
      categoryId: 'cat-mor',
      status: 'pendente',
      budgetKind: 'fixo',
      createdAt: '2026-11-21T10:00:00Z',
    },
    {
      id: 'nov-cancel-exp',
      type: 'despesa',
      description: 'Compra Cancelada',
      amountCents: 90000,
      date: '2026-11-15',
      categoryId: 'cat-ali',
      status: 'cancelado',
      createdAt: '2026-11-15T10:00:00Z',
    },
    // Compromisso futuro (Dezembro)
    {
      id: 'dec-future-exp',
      type: 'despesa',
      description: 'Parcela Dezembro',
      amountCents: 30000,
      date: '2026-12-28',
      categoryId: 'cat-mor',
      status: 'pendente',
      budgetKind: 'fixo',
      createdAt: '2026-11-21T10:00:00Z',
    }
  );

  const res = calculateDailyCeiling(state, '2026-11-01', '2026-11-30', '2026-11-21');

  // Saldo anterior considera apenas movimentações pagas de outubro (R$ 1.000,00)
  assert.equal(res.carryoverBeforePeriodCents, 100000);
  // Receitas confirmadas no período = R$ 2.000,00; pendente de R$ 1.500,00 fica segregada
  assert.equal(res.periodRevenuesCents, 200000);
  assert.equal(res.periodPendingRevenuesCents, 150000);
  // Saldo em caixa confirmado até 21/11 = 1000 + 2000 - 400 = R$ 2.600,00 (não desconta despesa pendente nem cancelada)
  assert.equal(res.currentCashBalanceCents, 260000);
  // Teto disponível reserva o compromisso pendente de R$ 300,00 do mês: 1000 + 2000 - 400 - 300 = R$ 2.300,00
  assert.equal(res.periodPaidExpensesCents, 40000);
  assert.equal(res.periodPendingExpensesCents, 30000);
  assert.equal(res.availableToSpendCents, 230000);
  // 230000 / 10 dias = 23000 (R$ 230,00/dia)
  assert.equal(res.dailyCeilingCents, 23000);
  // Compromisso futuro de dezembro preservado sem abater o ciclo atual
  assert.equal(res.futureCommitmentsCents, 30000);
  assert.equal(res.futureCommitmentsCount, 1);
});

test('dia de fechamento personalizado 28, alteração retroativa e radar em ciclo futuro', () => {
  const customRange = getPeriodRangeForReference('2026-11-21', 0, 28);
  assert.equal(customRange.start, '2026-10-29');
  assert.equal(customRange.end, '2026-11-28');

  const state = makeEmptyState();
  state.transactions.push({
    id: 'r-nov',
    type: 'receita',
    description: 'Salário',
    amountCents: 100000,
    date: '2026-11-05',
    categoryId: 'cat-sal',
    status: 'pago',
    createdAt: '',
  });
  const beforeRetro = calculateDailyCeiling(state, '2026-11-01', '2026-11-30', '2026-11-21');
  assert.equal(beforeRetro.dailyCeilingCents, 10000); // 100000 / 10

  // Lançamento retroativo em outubro reduz o saldo anterior e recalcula novembro
  state.transactions.push({
    id: 'retro-oct',
    type: 'despesa',
    description: 'Ajuste Retroativo Outubro',
    amountCents: 20000,
    date: '2026-10-15',
    categoryId: 'cat-mor',
    status: 'pago',
    createdAt: '',
  });
  const afterRetro = calculateDailyCeiling(state, '2026-11-01', '2026-11-30', '2026-11-21');
  assert.equal(afterRetro.carryoverBeforePeriodCents, -20000);
  assert.equal(afterRetro.availableToSpendCents, 80000);
  assert.equal(afterRetro.dailyCeilingCents, 8000);

  // Mudança de categoria atualiza relatório
  state.transactions[1].categoryId = 'cat-tra';
  const breakdown = calculateCategoryBreakdown(state.transactions, state.categories, 'despesa');
  assert.equal(breakdown[0].categoryId, 'cat-tra');

  // Radar em ciclo futuro (dezembro) com referência em novembro não conta dias cumpridos
  const decCeiling = calculateDailyCeiling(state, '2026-12-01', '2026-12-31', '2026-11-21');
  const futureRadar = calculateMicrospendingRadar([], state.categories, decCeiling);
  assert.equal(futureRadar.daysWithinCeiling, 0);
  assert.equal(futureRadar.estimatedSavingsCents, 0);
});

test('validação de backup JSON e hash de senha sem texto puro', async () => {
  const state = makeEmptyState();
  state.transactions.push({
    id: 'tx-1',
    type: 'despesa',
    description: 'Café',
    amountCents: 1500,
    date: '2026-11-21',
    categoryId: 'cat-ali',
    status: 'pago',
    createdAt: '2026-11-21T10:00:00Z',
  });

  // Backup tentando alterar e-mail da conta ativa deve preservar isolamento do e-mail ativo
  const exported = JSON.stringify({
    ...state,
    profile: { ...state.profile, email: 'outra.conta@evil.com', name: 'Nome Restaurado' },
  });
  const validResult = validateAndParseBackupJson(exported, state.profile);
  assert.equal(validResult.ok, true);
  if (validResult.ok) {
    assert.equal(validResult.workspace.profile.email, 'teste@teto.app');
    assert.equal(validResult.workspace.profile.name, 'Nome Restaurado');
    assert.equal(validResult.summary.transactionsCount, 1);
  }

  // Rejeita JSON inválido ou valor inválido
  const invalidJson = validateAndParseBackupJson('{corrompido', state.profile);
  assert.equal(invalidJson.ok, false);

  const invalidTx = validateAndParseBackupJson(
    JSON.stringify({
      ...state,
      transactions: [{ ...state.transactions[0], amountCents: -100 }],
    }),
    state.profile
  );
  assert.equal(invalidTx.ok, false);

  // Verifica hash das contas demo
  const lucas = DEMO_ACCOUNTS[0];
  const computed = await hashPasswordWithSalt('teto@2026', lucas.passwordSalt);
  assert.equal(computed, lucas.passwordHash);
});

test('recorrências respeitam skippedOccurrenceKeys, endDate e pausa (active=false)', () => {
  const state = makeEmptyState();
  state.recurringRules.push(
    {
      id: 'rec-ativa',
      type: 'despesa',
      description: 'Streaming',
      amountCents: 3990,
      categoryId: 'cat-mor',
      frequency: 'mensal',
      startDate: '2026-10-05',
      endDate: '2026-12-10',
      defaultStatus: 'pendente',
      active: true,
      createdAt: '2026-10-01T10:00:00Z',
    },
    {
      id: 'rec-pausada',
      type: 'despesa',
      description: 'Clube Pausado',
      amountCents: 5000,
      categoryId: 'cat-mor',
      frequency: 'mensal',
      startDate: '2026-10-05',
      defaultStatus: 'pendente',
      active: false,
      createdAt: '2026-10-01T10:00:00Z',
    }
  );
  // Ocorrência de novembro marcada como excluída pelo usuário
  state.skippedOccurrenceKeys.push('rec-ativa::2026-11-05');

  const expanded = expandTransactionsThroughDate(state, '2027-02-01');
  const activeVirtual = expanded.filter((t) => t.recurrenceRuleId === 'rec-ativa');
  const pausedVirtual = expanded.filter((t) => t.recurrenceRuleId === 'rec-pausada');

  // Outubro e Dezembro aparecem; Novembro foi ignorado e Janeiro passou de endDate
  assert.deepEqual(
    activeVirtual.map((t) => t.date),
    ['2026-10-05', '2026-12-05']
  );
  assert.equal(pausedVirtual.length, 0);
});

test('evolução diária, travas de estorno e validação completa de parcelamentos (12x e limites)', () => {
  const state = makeEmptyState();
  state.transactions.push(
    {
      id: 'evo-r',
      type: 'receita',
      description: 'Salário',
      amountCents: 100000,
      date: '2026-11-01',
      categoryId: 'cat-sal',
      status: 'pago',
      createdAt: '',
    },
    {
      id: 'evo-d',
      type: 'despesa',
      description: 'Mercado',
      amountCents: 10000,
      date: '2026-11-02',
      categoryId: 'cat-ali',
      status: 'pago',
      createdAt: '',
    }
  );
  state.reserveMovements.push({
    id: 'evo-res',
    type: 'aporte',
    amountCents: 20000,
    date: '2026-11-03',
    description: 'Aporte Reserva',
    createdAt: '',
  });

  const evo = calculateDailyEvolution(state, '2026-11-01', '2026-11-05');
  assert.equal(evo.length, 5);
  assert.equal(evo[0].cumulativeBalanceCents, 100000);
  assert.equal(evo[1].cumulativeBalanceCents, 90000);
  assert.equal(evo[2].cumulativeBalanceCents, 70000);
  assert.equal(evo[2].projectedCeilingCents, 23333); // 70000 / 3 dias truncado

  // Parcelamento 12x de R$ 100,00 (10000 centavos = 4x834 + 8x833)
  const p12 = generateInstallments({
    description: 'Fone',
    totalAmountCents: 10000,
    installmentsCount: 12,
    purchaseDate: '2026-11-21',
    firstDueDate: '2026-11-21',
    categoryId: 'cat-mor',
    firstInstallmentPaid: true,
  });
  assert.equal(p12.length, 12);
  assert.equal(
    p12.reduce((acc, p) => acc + p.amountCents, 0),
    10000
  );
  assert.equal(p12[0].amountCents, 834);
  assert.equal(p12[11].amountCents, 833);

  assert.throws(() =>
    generateInstallments({
      description: 'Inválido 1x',
      totalAmountCents: 1000,
      installmentsCount: 1,
      purchaseDate: '2026-11-21',
      firstDueDate: '2026-11-21',
      categoryId: 'cat-mor',
      firstInstallmentPaid: true,
    })
  );

  // Travas de estorno (não permite re-estornar estorno ou item cancelado)
  const { updatedOriginal, reversalEntry } = createReversalPair(state.transactions[1], '2026-11-21');
  assert.throws(() => createReversalPair(updatedOriginal, '2026-11-21'));
  assert.throws(() => createReversalPair(reversalEntry, '2026-11-21'));
});

import {
  createBeatrizDemoWorkspace,
  createLucasDemoWorkspace,
} from '../data/seedData';
import {
  analyzeReserveGoalConsistency,
  analyzeSameDayOrdering,
  extractMonetaryAmountFromPrompt,
  interpretAssistantPrompt,
  sortReserveMovements,
  validateGeminiSimulationResponse,
} from './ceilingEngine';
import {
  archiveGoalOperation,
  contributeToGoalOperation,
  correctArchivedGoalReserveMovementOperation,
  createGoalOperation,
  createInstallmentsOperation,
  createRecurringRuleOperation,
  createReserveMovementOperation,
  deleteGoalOperation,
  deleteInstallmentGroupOperation,
  deleteRecurringRuleOperation,
  deleteReserveMovementOperation,
  deleteTransactionOperation,
  editGoalOperation,
  getReconciliationQuarantineEntries,
  previewGoalReserveReconciliation,
  reconcileGoalReserveLedgerOperation,
  reverseReserveMovementOperation,
  reverseTransactionOperation,
  saveTransactionOperation,
  toggleRecurringRuleOperation,
  toggleTransactionStatusOperation,
  transferBetweenGoalsOperation,
  updateReverseBudgetFieldOperation,
  withdrawFromGoalOperation,
} from './operations';
import {
  getPreservedCorruptedSnapshot,
  inspectAndRecoverWorkspace,
  LocalStorageRepository,
  recoverPartialBackupJson,
  validatePasswordStrength,
} from '../storage/repository';
import {
  createApp,
  InMemoryRateLimitStore,
  type CreateAppOptions,
} from '../../server';

test('Teto IA nunca inventa valores e diferencia perguntas informativas de simulações', () => {
  const state = makeEmptyState();
  state.transactions.push({
    id: 'sal-ia',
    type: 'receita',
    description: 'Salário',
    amountCents: 200000,
    date: '2026-11-05',
    categoryId: 'cat-sal',
    status: 'pago',
    createdAt: '2026-11-05T10:00:00Z',
  });
  state.reserveMovements.push({
    id: 'res-ia',
    type: 'aporte',
    amountCents: 30000,
    date: '2026-11-06',
    description: 'Reserva inicial',
    createdAt: '2026-11-06T10:00:00Z',
  });

  const beforeSnapshot = JSON.stringify(state);
  const ceiling = calculateDailyCeiling(state, '2026-11-01', '2026-11-30', '2026-11-21');

  // Perguntas de compra sem preço jamais devem assumir R$ 55,00
  for (const prompt of [
    'Posso pedir pizza hoje?',
    'Quero comprar uma roupa',
    'Posso pedir um lanche ou delivery?',
    'Posso pedir 2 pizzas no dia 15?',
  ]) {
    const res = analyzeAssistantPrompt(prompt, ceiling, state, '2026-11-21');
    assert.equal(res.amountCents, undefined, `Não deve inventar amountCents para "${prompt}"`);
    assert.equal(res.projectedFreeCents, undefined);
    assert.match(res.replyText, /informe o pre[çc]o|sem inventar valores/i);
  }

  // Perguntas sobre poupança/reserva sem valor jamais devem assumir R$ 100,00
  for (const prompt of [
    'Quanto devo guardar?',
    'Devo poupar este mês?',
    'Qual o saldo ideal da reserva?',
  ]) {
    const res = analyzeAssistantPrompt(prompt, ceiling, state, '2026-11-21');
    assert.equal(res.amountCents, undefined, `Não deve inventar aporte para "${prompt}"`);
    assert.equal(res.projectedFreeCents, undefined);
  }

  // Extrator deve ignorar datas, horários, porcentagens, anos, parcelas e quantidades
  assert.equal(extractMonetaryAmountFromPrompt('Posso pedir 2 pizzas no dia 15?'), null);
  assert.equal(
    extractMonetaryAmountFromPrompt('Compra em 12x no dia 10/11 às 14:30 com 15% de desconto'),
    null
  );
  assert.equal(extractMonetaryAmountFromPrompt('Gastos de janeiro de 2026'), null);
  assert.equal(extractMonetaryAmountFromPrompt('Economizei por 5 dias em 2026-11-21'), null);

  // Extrator aceita formatos monetários explícitos corretamente em centavos
  assert.equal(extractMonetaryAmountFromPrompt('Posso pedir pizza de R$ 55?'), 5500);
  assert.equal(extractMonetaryAmountFromPrompt('Quero gastar 45,50 reais no cinema'), 4550);
  assert.equal(extractMonetaryAmountFromPrompt('Comprei por R$ 1.250,90 no cartão'), 125090);
  assert.equal(extractMonetaryAmountFromPrompt('Quanto sobra se eu guardar R$ 100?'), 10000);

  // Simulação com valor real calcula sem alterar estado
  const sim = analyzeAssistantPrompt('Quanto sobra se eu guardar R$ 100?', ceiling, state, '2026-11-21');
  assert.equal(sim.amountCents, 10000);
  assert.equal(sim.projectedFreeCents, 160000);
  assert.equal(sim.projectedDailyCents, 16000);
  assert.equal(JSON.stringify(state), beforeSnapshot);
});

test('ordenação determinística usa occurredAt apenas quando ambos existem e ignora createdAt', () => {
  const txs: Transaction[] = [
    {
      id: 'a',
      type: 'despesa',
      description: 'Jantar',
      amountCents: 3000,
      date: '2026-11-21',
      occurredAt: '20:15',
      categoryId: 'cat-ali',
      status: 'pago',
      createdAt: '2026-11-21T08:00:00Z', // createdAt mais antigo não deve vencer occurredAt!
    },
    {
      id: 'b',
      type: 'despesa',
      description: 'Almoço',
      amountCents: 9000,
      date: '2026-11-21',
      occurredAt: '12:30',
      categoryId: 'cat-ali',
      status: 'pago',
      createdAt: '2026-11-21T23:59:00Z',
    },
  ];

  const sortedByTime = sortTransactions(txs);
  assert.deepEqual(
    sortedByTime.map((t) => t.id),
    ['a', 'b']
  );
  assert.equal(analyzeSameDayOrdering(txs).hasAmbiguity, false);

  // Sem occurredAt: createdAt diferente NÃO deve interferir — desempate é valor desc e descrição asc
  const sameDayNoTime: Transaction[] = [
    {
      id: 'x1',
      type: 'despesa',
      description: 'Zebra',
      amountCents: 5000,
      date: '2026-11-21',
      categoryId: 'cat-ali',
      status: 'pago',
      createdAt: '2026-11-21T22:00:00Z',
    },
    {
      id: 'x2',
      type: 'despesa',
      description: 'Abacate',
      amountCents: 5000,
      date: '2026-11-21',
      categoryId: 'cat-ali',
      status: 'pago',
      createdAt: '2026-11-21T07:00:00Z',
    },
    {
      id: 'x3',
      type: 'despesa',
      description: 'Mercado',
      amountCents: 12000,
      date: '2026-11-21',
      categoryId: 'cat-ali',
      status: 'pago',
      createdAt: '2026-11-21T01:00:00Z',
    },
  ];

  const sortedFallback = sortTransactions(sameDayNoTime);
  assert.deepEqual(
    sortedFallback.map((t) => t.id),
    ['x3', 'x2', 'x1']
  );
  const ambiguity = analyzeSameDayOrdering(sameDayNoTime);
  assert.equal(ambiguity.hasAmbiguity, true);
  assert.deepEqual(ambiguity.ambiguousDates, ['2026-11-21']);

  const resSorted = sortReserveMovements([
    {
      id: 'r1',
      type: 'aporte',
      amountCents: 10000,
      date: '2026-11-21',
      occurredAt: '09:00',
      description: 'Manhã',
      createdAt: '2026-11-21T23:00:00Z',
    },
    {
      id: 'r2',
      type: 'aporte',
      amountCents: 5000,
      date: '2026-11-21',
      occurredAt: '18:00',
      description: 'Tarde',
      createdAt: '2026-11-21T01:00:00Z',
    },
  ]);
  assert.deepEqual(
    resSorted.map((m) => m.id),
    ['r2', 'r1']
  );
});

test('operações centralizadas de transações, parcelamento, recorrência e estorno mantêm integridade', () => {
  let state = makeEmptyState();

  // Criação com validação
  const badTime = saveTransactionOperation(state, {
    type: 'despesa',
    description: 'Café',
    amountCents: 1000,
    date: '2026-11-21',
    occurredAt: '25:99',
    categoryId: 'cat-ali',
    status: 'pago',
  });
  assert.equal(badTime.ok, false);

  const created = saveTransactionOperation(state, {
    type: 'despesa',
    description: 'Café Expresso',
    amountCents: 1200,
    date: '2026-11-21',
    occurredAt: '09:30',
    categoryId: 'cat-ali',
    budgetKind: 'livre',
    status: 'pago',
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  state = created.state;
  assert.equal(state.transactions.length, 1);
  assert.equal(state.transactions[0].occurredAt, '09:30');

  // Estorno e bloqueio de estorno duplicado via relatedTransactionId
  const rev1 = reverseTransactionOperation(state, state.transactions[0], '2026-11-21');
  assert.equal(rev1.ok, true);
  if (!rev1.ok) return;
  state = rev1.state;
  assert.equal(state.transactions.length, 2);

  // Mesmo se tentarem estornar novamente passando o objeto antigo (antes da atualização local), bloqueia!
  const dupRev = reverseTransactionOperation(
    state,
    { ...state.transactions[0], status: 'pago', reversedById: undefined },
    '2026-11-21'
  );
  assert.equal(dupRev.ok, false);

  // Parcelamento e exclusão preservando parcela estornada
  const inst = createInstallmentsOperation(state, {
    description: 'Monitor',
    totalAmountCents: 30000,
    installmentsCount: 3,
    purchaseDate: '2026-11-21',
    firstDueDate: '2026-11-25',
    categoryId: 'cat-mor',
    firstInstallmentPaid: true,
  });
  assert.equal(inst.ok, true);
  if (!inst.ok) return;
  state = inst.state;
  const groupId = inst.installments[0].installmentGroupId!;

  const revParcel1 = reverseTransactionOperation(state, inst.installments[0], '2026-11-25');
  assert.equal(revParcel1.ok, true);
  if (!revParcel1.ok) return;
  state = revParcel1.state;

  const delGroup = deleteInstallmentGroupOperation(state, groupId);
  assert.equal(delGroup.ok, true);
  if (!delGroup.ok) return;
  assert.equal(delGroup.removedCount, 2);
  assert.equal(delGroup.preservedReversedCount, 1);
  state = delGroup.state;

  // Recorrência: criar, pausar, excluir
  const rec = createRecurringRuleOperation(state, {
    type: 'despesa',
    description: 'Academia',
    amountCents: 9900,
    categoryId: 'cat-mor',
    budgetKind: 'fixo',
    frequency: 'mensal',
    startDate: '2026-11-10',
    defaultStatus: 'pendente',
    active: true,
  });
  assert.equal(rec.ok, true);
  if (!rec.ok) return;
  state = rec.state;
  const toggled = toggleRecurringRuleOperation(state, rec.rule.id);
  assert.equal(toggled.ok, true);
  if (!toggled.ok) return;
  assert.equal(toggled.state.recurringRules[0].active, false);
  const removed = deleteRecurringRuleOperation(toggled.state, rec.rule.id);
  assert.equal(removed.ok, true);
  if (!removed.ok) return;
  assert.equal(removed.state.recurringRules.length, 0);
});

test('operações de reserva e metas nunca criam dinheiro, impedem saldo negativo e conciliam legado', () => {
  let state = makeEmptyState();

  // Receita base de R$ 3.000,00
  const r0 = saveTransactionOperation(state, {
    type: 'receita',
    description: 'Salário',
    amountCents: 300000,
    date: '2026-11-05',
    categoryId: 'cat-sal',
    status: 'pago',
  });
  assert.equal(r0.ok, true);
  if (!r0.ok) return;
  state = r0.state;

  // Aporte geral na reserva de R$ 1.000,00
  const ap1 = createReserveMovementOperation(state, {
    type: 'aporte',
    amountCents: 100000,
    description: 'Reserva Geral',
    date: '2026-11-06',
  });
  assert.equal(ap1.ok, true);
  if (!ap1.ok) return;
  state = ap1.state;

  // Criar duas metas e editar uma
  const g1Res = createGoalOperation(state, {
    title: 'Viagem',
    targetCents: 80000,
    deadlineLabel: 'Dezembro 2026',
    icon: 'flight_takeoff',
  });
  assert.equal(g1Res.ok, true);
  if (!g1Res.ok) return;
  state = g1Res.state;

  const g2Res = createGoalOperation(state, {
    title: 'Notebook',
    targetCents: 200000,
    deadlineLabel: 'Março 2027',
    icon: 'laptop_mac',
  });
  assert.equal(g2Res.ok, true);
  if (!g2Res.ok) return;
  state = g2Res.state;

  const editedGoal = editGoalOperation(state, g1Res.goal.id, {
    title: 'Viagem Sul',
    targetCents: 90000,
    deadlineLabel: 'Janeiro 2027',
    icon: 'flight_takeoff',
  });
  assert.equal(editedGoal.ok, true);
  if (!editedGoal.ok) return;
  state = editedGoal.state;
  assert.equal(state.goals.find((g) => g.id === g1Res.goal.id)?.title, 'Viagem Sul');

  // Alocar R$ 600,00 da Reserva Livre para Viagem Sul (não muda saldo da reserva geral!)
  const allocFromFree = contributeToGoalOperation(state, {
    goalId: g1Res.goal.id,
    amountCents: 60000,
    source: 'reserva_livre',
    date: '2026-11-08',
  });
  assert.equal(allocFromFree.ok, true);
  if (!allocFromFree.ok) return;
  state = allocFromFree.state;
  assert.equal(calculateReserveBalanceCents(state.reserveMovements), 100000);
  assert.equal(analyzeReserveGoalConsistency(state).unallocatedReserveCents, 40000);

  // Tentar alocar mais R$ 500,00 da Reserva Livre deve falhar (só há R$ 400,00 livres)
  const overAlloc = contributeToGoalOperation(state, {
    goalId: g2Res.goal.id,
    amountCents: 50000,
    source: 'reserva_livre',
    date: '2026-11-08',
  });
  assert.equal(overAlloc.ok, false);

  // Tentar resgatar R$ 600,00 direto da reserva geral (sem passar pela meta) deve ser bloqueado
  const blockedResgate = createReserveMovementOperation(state, {
    type: 'resgate',
    amountCents: 60000,
    description: 'Tentativa indevida',
    date: '2026-11-09',
  });
  assert.equal(blockedResgate.ok, false);

  // Tentar excluir o aporte inicial de R$ 1.000,00 também deve ser bloqueado pois já há R$ 600,00 alocados
  const blockedDelRes = deleteReserveMovementOperation(state, ap1.movement.id);
  assert.equal(blockedDelRes.ok, false);

  // Transferência entre metas (R$ 250,00 de Viagem para Notebook): reserva total permanece R$ 1.000,00
  const transfer = transferBetweenGoalsOperation(state, {
    fromGoalId: g1Res.goal.id,
    toGoalId: g2Res.goal.id,
    amountCents: 25000,
    date: '2026-11-10',
  });
  assert.equal(transfer.ok, true);
  if (!transfer.ok) return;
  state = transfer.state;
  assert.equal(calculateReserveBalanceCents(state.reserveMovements), 100000);
  assert.equal(state.goals.find((g) => g.id === g1Res.goal.id)?.savedCents, 35000);
  assert.equal(state.goals.find((g) => g.id === g2Res.goal.id)?.savedCents, 25000);

  // Aporte direto do Teto Livre para Notebook (+R$ 300,00): aumenta reserva para R$ 1.300,00 e reduz teto
  const ceilingBefore = calculateDailyCeiling(state, '2026-11-01', '2026-11-30', '2026-11-21');
  const fromCeiling = contributeToGoalOperation(state, {
    goalId: g2Res.goal.id,
    amountCents: 30000,
    source: 'teto_livre',
    date: '2026-11-12',
  });
  assert.equal(fromCeiling.ok, true);
  if (!fromCeiling.ok) return;
  state = fromCeiling.state;
  assert.equal(calculateReserveBalanceCents(state.reserveMovements), 130000);
  const ceilingAfter = calculateDailyCeiling(state, '2026-11-01', '2026-11-30', '2026-11-21');
  assert.equal(ceilingAfter.availableToSpendCents, ceilingBefore.availableToSpendCents - 30000);

  // Devolução de Notebook para Reserva Livre e depois resgate para Teto Livre
  const w1 = withdrawFromGoalOperation(state, {
    goalId: g2Res.goal.id,
    amountCents: 15000,
    destination: 'reserva_livre',
    date: '2026-11-13',
  });
  assert.equal(w1.ok, true);
  if (!w1.ok) return;
  state = w1.state;
  assert.equal(calculateReserveBalanceCents(state.reserveMovements), 130000);

  const w2 = withdrawFromGoalOperation(state, {
    goalId: g1Res.goal.id,
    amountCents: 10000,
    destination: 'teto_livre',
    date: '2026-11-14',
  });
  assert.equal(w2.ok, true);
  if (!w2.ok) return;
  state = w2.state;
  assert.equal(calculateReserveBalanceCents(state.reserveMovements), 120000);

  // Excluir meta devolve o valor restante dela para reserva livre mantendo consistência 100%
  const delGoal = deleteGoalOperation(state, g1Res.goal.id);
  assert.equal(delGoal.ok, true);
  if (!delGoal.ok) return;
  state = delGoal.state;
  const finalConsistency = analyzeReserveGoalConsistency(state);
  assert.equal(finalConsistency.isConsistent, true);
  assert.equal(finalConsistency.totalReserveCents, 120000);
  assert.equal(finalConsistency.totalAllocatedToGoalsCents, 40000);
  assert.equal(finalConsistency.unallocatedReserveCents, 80000);

  // Conciliação explícita de cenário legado com metas > reserva limita sem criar dinheiro
  const brokenLegacy: WorkspaceState = {
    ...makeEmptyState(),
    reserveMovements: [
      {
        id: 'leg-r1',
        type: 'aporte',
        amountCents: 20000,
        date: '2026-11-01',
        description: 'Reserva real',
        createdAt: '',
      },
    ],
    goals: [
      {
        id: 'leg-g1',
        title: 'Meta legada inflada',
        targetCents: 50000,
        savedCents: 45000,
        deadlineLabel: '2027',
        icon: 'flag',
        createdAt: '',
      },
    ],
  };
  assert.equal(analyzeReserveGoalConsistency(brokenLegacy).isConsistent, false);
  // Sem confirmação explícita do usuário, conciliação que reduz saldos deve recusar
  const blockedWithoutConfirm = reconcileGoalReserveLedgerOperation(brokenLegacy, '2026-11-21');
  assert.equal(blockedWithoutConfirm.ok, false);

  const reconciled = reconcileGoalReserveLedgerOperation(brokenLegacy, '2026-11-21', {
    confirmBalanceAdjustment: true,
  });
  assert.equal(reconciled.ok, true);
  if (!reconciled.ok) return;
  assert.equal(reconciled.state.goals[0].savedCents, 20000);
  assert.equal(analyzeReserveGoalConsistency(reconciled.state).isConsistent, true);
});

test('orçamento reverso centralizado bloqueia redução de reserva abaixo do alocado em metas', () => {
  let state = createLucasDemoWorkspace('2026-11-21');
  const blocked = updateReverseBudgetFieldOperation(state, {
    field: 'monthlyReserveGoalCents',
    valueCents: 0,
    periodStart: '2026-11-01',
    periodEnd: '2026-11-30',
    referenceDate: '2026-11-21',
  });
  // Em Lucas, total alocado em metas = R$ 1.250,00 e reserva anterior = R$ 1.250,00 -> reduzir reserva do mês para 0 mantém R$ 1.250,00 (>= 1.250)
  // Agora alocamos +R$ 100 da reserva livre do mês atual para exigir reserva mínima de R$ 1.350,00
  const alloc = contributeToGoalOperation(state, {
    goalId: 'goal-viagem',
    amountCents: 10000,
    source: 'reserva_livre',
    date: '2026-11-21',
  });
  assert.equal(alloc.ok, true);
  if (!alloc.ok) return;
  state = alloc.state;

  const blockedNow = updateReverseBudgetFieldOperation(state, {
    field: 'monthlyReserveGoalCents',
    valueCents: 0,
    periodStart: '2026-11-01',
    periodEnd: '2026-11-30',
    referenceDate: '2026-11-21',
  });
  assert.equal(blockedNow.ok, false);
  assert.equal(blocked.ok, true);
});

test('workspaces demo de Lucas e Beatriz nascem 100% consistentes entre reserva, metas e teto', () => {
  for (const ws of [
    createLucasDemoWorkspace('2026-11-21'),
    createBeatrizDemoWorkspace('2026-11-21'),
  ]) {
    const consistency = analyzeReserveGoalConsistency(ws);
    assert.equal(consistency.isConsistent, true);
    assert.ok(consistency.totalReserveCents > 0);
    const ceiling = calculateDailyCeiling(ws, '2026-11-01', '2026-11-30', '2026-11-21');
    assert.ok(Number.isInteger(ceiling.dailyCeilingCents));
    assert.ok(Number.isInteger(ceiling.availableToSpendCents));
  }
});

test('validação de senha, recuperação parcial, proteção contra sobrescrita e falha de cota no armazenamento', () => {
  assert.equal(validatePasswordStrength('123456').ok, false);
  assert.equal(validatePasswordStrength('abcdefgh').ok, false);
  assert.equal(validatePasswordStrength('12345678').ok, false);
  assert.equal(validatePasswordStrength('teto2026').ok, true);

  // Recuperação parcial mantém itens válidos quando apenas 1 item do backup está corrompido
  const base = makeEmptyState();
  base.transactions.push(
    {
      id: 'ok-1',
      type: 'despesa',
      description: 'Válido',
      amountCents: 1500,
      date: '2026-11-21',
      categoryId: 'cat-ali',
      status: 'pago',
      createdAt: '',
    },
    {
      id: 'bad-1',
      type: 'despesa',
      description: 'Inválido',
      amountCents: -999,
      date: '2026-11-21',
      categoryId: 'cat-ali',
      status: 'pago',
      createdAt: '',
    }
  );

  const partial = recoverPartialBackupJson(JSON.stringify(base), base.profile);
  assert.equal(partial.ok, true);
  if (partial.ok) {
    assert.equal(partial.workspace.transactions.length, 1);
    assert.equal(partial.workspace.transactions[0].id, 'ok-1');
    assert.equal(partial.report.rejectedCount, 1);
    assert.equal(partial.report.hadPartialRecovery, true);
  }

  // Migração v2 -> v3 gera histórico de alocações sem inventar saldo
  const legacyV2 = {
    ...makeEmptyState(),
    version: 2,
    reserveMovements: [
      {
        id: 'r-v2',
        type: 'aporte',
        amountCents: 50000,
        date: '2026-11-01',
        description: 'Reserva v2',
        createdAt: '',
      },
    ],
    goals: [
      {
        id: 'g-v2',
        title: 'Meta v2',
        targetCents: 100000,
        savedCents: 30000,
        deadlineLabel: '2027',
        icon: 'flag',
        createdAt: '',
      },
    ],
  };
  const migrated = inspectAndRecoverWorkspace(legacyV2);
  assert.equal(migrated.ok, true);
  if (migrated.ok) {
    assert.equal(migrated.workspace.version, 3);
    assert.equal(migrated.report.migratedFromVersion, 2);
    assert.equal(analyzeReserveGoalConsistency(migrated.workspace).isConsistent, true);
  }

  // Simula window.localStorage para testar não-sobrescrita em corrupção e falha de escrita (QuotaExceededError)
  const store = new Map<string, string>();
  let failOnKeyPrefix: string | null = null;
  const prevWindow = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        if (failOnKeyPrefix && k.startsWith(failOnKeyPrefix)) {
          throw new Error('QuotaExceededError');
        }
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    },
    sessionStorage: {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    },
  };

  try {
    const repo = new LocalStorageRepository();
    const corruptRaw = '{json-quebrado-usuario';
    store.set('teto_workspace_v2_demo-lucas', corruptRaw);

    const loadCorrupted = repo.loadForAccountSafe('demo-lucas');
    assert.equal(loadCorrupted.ok, false);
    assert.equal(loadCorrupted.recoveryReport?.hadCorruption, true);
    assert.equal(loadCorrupted.recoveryReport?.rawSnapshotPreserved, true);
    // O registro original e o backup bruto NÃO podem ter sido sobrescritos no boot!
    assert.equal(store.get('teto_workspace_v2_demo-lucas'), corruptRaw);
    assert.equal(getPreservedCorruptedSnapshot('demo-lucas'), corruptRaw);

    // Simula erro de cota ao salvar
    failOnKeyPrefix = 'teto_workspace_v2_';
    const writeFail = repo.saveForAccount('demo-lucas', makeEmptyState());
    assert.equal(writeFail.ok, false);
    assert.ok(writeFail.error && writeFail.error.length > 10);
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
  }
});

async function withTestServer<T>(
  options: CreateAppOptions,
  fn: (baseUrl: string) => Promise<T>
): Promise<T> {
  const app = await createApp({ enableVite: false, ...options });
  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const baseUrl = `http://127.0.0.1:${address.port}`;
    return await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

function makeSampleFinancialContext() {
  return {
    periodLabel: 'Novembro 2026',
    referenceDate: '2026-11-21',
    remainingDays: 10,
    isPeriodClosed: false,
    isDeficit: false,
    availableToSpendCents: 150000,
    dailyCeilingCents: 15000,
    plannedFreeCeilingCents: 200000,
    periodRevenuesCents: 300000,
    periodPendingRevenuesCents: 0,
    periodFixedExpensesCents: 80000,
    periodVariableExpensesCents: 50000,
    currentCashBalanceCents: 170000,
    reserveBalanceCents: 50000,
    topCategories: [{ name: 'Alimentação', totalCents: 35000 }],
    availableCategories: [
      { id: 'cat-ali', name: 'Alimentação', type: 'despesa' },
      { id: 'cat-sal', name: 'Salário', type: 'receita' },
    ],
  };
}

test('Teto IA local interpreta múltiplos valores, saldo mencionado, comparações e perguntas informativas sem inventar valores', () => {
  const state = makeEmptyState();
  state.transactions.push({
    id: 'sal-multi',
    type: 'receita',
    description: 'Salário',
    amountCents: 200000,
    date: '2026-11-05',
    categoryId: 'cat-sal',
    status: 'pago',
    createdAt: '2026-11-05T10:00:00Z',
  });
  const ceiling = calculateDailyCeiling(state, '2026-11-01', '2026-11-30', '2026-11-21');
  const before = JSON.stringify(state);

  // Saldo + operação: extrai apenas a operação (R$ 100) e mantém teto real da conta
  const saldoPlusSpend = analyzeAssistantPrompt(
    'Tenho R$ 500 e quero gastar R$ 100',
    ceiling,
    state,
    '2026-11-21'
  );
  assert.equal(saldoPlusSpend.amountCents, 10000);
  assert.match(saldoPlusSpend.replyText, /R\$\s*500,00/);

  const reservePlusBuy = analyzeAssistantPrompt(
    'Tenho R$ 1.000 de reserva, posso comprar algo de R$ 100?',
    ceiling,
    state,
    '2026-11-21'
  );
  assert.equal(reservePlusBuy.amountCents, 10000);

  // Comparação entre dois valores -> solicita escolha única sem simular
  const comparison = analyzeAssistantPrompt(
    'Vale mais gastar R$ 80 ou R$ 120?',
    ceiling,
    state,
    '2026-11-21'
  );
  assert.equal(comparison.amountCents, undefined);
  assert.equal(comparison.projectedFreeCents, undefined);

  // Operações mistas -> solicita esclarecimento sem simular
  const mixed = analyzeAssistantPrompt(
    'Quero guardar R$ 200 e gastar R$ 50',
    ceiling,
    state,
    '2026-11-21'
  );
  assert.equal(mixed.amountCents, undefined);
  assert.equal(mixed.projectedFreeCents, undefined);

  // Apenas saldo mencionado -> responde com saldo real da conta e sem simulação
  const saldoOnly = analyzeAssistantPrompt('Tenho R$ 500', ceiling, state, '2026-11-21');
  assert.equal(saldoOnly.amountCents, undefined);
  assert.match(saldoOnly.replyText, /dados reais/i);

  // Saldo + verbo sem valor da compra -> solicita valor sem assumir R$ 500
  const saldoMissingAmount = analyzeAssistantPrompt(
    'Tenho R$ 500 e quero gastar',
    ceiling,
    state,
    '2026-11-21'
  );
  assert.equal(saldoMissingAmount.amountCents, undefined);
  assert.match(saldoMissingAmount.replyText, /preço|valor/i);

  // Pergunta informativa pura -> não pede preço de compra e mostra teto real
  const infoDaily = analyzeAssistantPrompt(
    'Quanto posso gastar por dia?',
    ceiling,
    state,
    '2026-11-21'
  );
  assert.equal(infoDaily.amountCents, undefined);
  assert.equal(infoDaily.projectedFreeCents, undefined);
  assert.match(infoDaily.replyText, /200,00\/dia/i);

  // Valores negativos não são simulados
  assert.equal(interpretAssistantPrompt('Posso gastar R$ -50?').expectedAmountCents, null);

  assert.equal(JSON.stringify(state), before);
});

test('Validação server-side do Gemini rejeita divergências, valores inventados, tipos incorretos e aplica segurança HTTP + rate limit', async () => {
  // 1) Cobertura completa dos 13 cenários de validação exata no endpoint /api/ai/assistant
  let mockedGeminiPayload: Record<string, unknown> = {
    replyText: 'Resposta teste.',
    simulationKind: 'nenhum',
    simulationAmountCents: 0,
  };

  await withTestServer(
    {
      apiKeyOverride: 'fake-test-key-for-mock',
      rateLimiter: new InMemoryRateLimitStore({ maxRequests: 100, windowMs: 60_000 }),
      geminiClientFactory: () => ({
        models: {
          async generateContent() {
            return { text: JSON.stringify(mockedGeminiPayload) };
          },
        },
      }),
    },
    async (baseUrl) => {
      const ctx = makeSampleFinancialContext();
      const postAssistant = async (prompt: string) => {
        const resp = await fetch(`${baseUrl}/api/ai/assistant`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt, financialContext: ctx, history: [] }),
        });
        return { status: resp.status, json: (await resp.json()) as Record<string, any> };
      };

      // Caso 1: R$ 100 correspondente
      mockedGeminiPayload = {
        replyText: 'Simulação de R$ 100,00.',
        simulationKind: 'despesa',
        simulationAmountCents: 10000,
        suggestedDescription: 'Compra',
        suggestedCategoryId: 'cat-ali',
      };
      const c1 = await postAssistant('Posso gastar R$ 100?');
      assert.equal(c1.status, 200);
      assert.equal(c1.json.analysis.amountCents, 10000);
      assert.equal(c1.json.simulationRejected, undefined);

      // Caso 2: R$ 100,50 correspondente
      mockedGeminiPayload = {
        replyText: 'Simulação de R$ 100,50.',
        simulationKind: 'despesa',
        simulationAmountCents: 10050,
        suggestedDescription: 'Compra',
        suggestedCategoryId: 'cat-ali',
      };
      const c2 = await postAssistant('Posso gastar R$ 100,50?');
      assert.equal(c2.json.analysis.amountCents, 10050);

      // Caso 3: R$ 1.500,00 correspondente
      mockedGeminiPayload = {
        replyText: 'Simulação de R$ 1.500,00.',
        simulationKind: 'despesa',
        simulationAmountCents: 150000,
        suggestedDescription: 'Compra maior',
        suggestedCategoryId: 'cat-ali',
      };
      const c3 = await postAssistant('Posso gastar R$ 1.500,00?');
      assert.equal(c3.json.analysis.amountCents, 150000);

      // Caso 4: Gemini retorna valor divergente (15000 para pergunta de R$ 100) -> rejeitado
      mockedGeminiPayload = {
        replyText: 'Simulando R$ 150,00.',
        simulationKind: 'despesa',
        simulationAmountCents: 15000,
      };
      const c4 = await postAssistant('Posso gastar R$ 100?');
      assert.equal(c4.json.simulationRejected, true);
      assert.equal(c4.json.analysis.amountCents, undefined);

      // Caso 5: Pergunta sem valor + Gemini tenta inventar R$ 55,00 -> rejeitado
      mockedGeminiPayload = {
        replyText: 'Simulando R$ 55,00.',
        simulationKind: 'despesa',
        simulationAmountCents: 5500,
      };
      const c5 = await postAssistant('Posso pedir pizza hoje?');
      assert.equal(c5.json.simulationRejected, true);
      assert.equal(c5.json.analysis.amountCents, undefined);

      // Caso 6: Valor negativo / não inteiro / fora do limite -> rejeitado
      for (const badVal of [-100, 100.5, 999_999_999_999]) {
        mockedGeminiPayload = {
          replyText: 'Inválido.',
          simulationKind: 'despesa',
          simulationAmountCents: badVal,
        };
        const cBad = await postAssistant('Posso gastar R$ 100?');
        assert.equal(cBad.json.simulationRejected, true);
        assert.equal(cBad.json.analysis.amountCents, undefined);
      }

      // Caso 7: Pergunta com dois valores -> se Gemini escolher um, rejeita
      mockedGeminiPayload = {
        replyText: 'Simulando R$ 80,00.',
        simulationKind: 'despesa',
        simulationAmountCents: 8000,
      };
      const c7 = await postAssistant('Vale mais gastar R$ 80 ou R$ 120?');
      assert.equal(c7.json.simulationRejected, true);
      assert.equal(c7.json.analysis.amountCents, undefined);

      // Caso 8: Pergunta com data, porcentagem e parcelas + R$ 100 -> extrai apenas 10000
      mockedGeminiPayload = {
        replyText: 'Simulação de R$ 100,00.',
        simulationKind: 'despesa',
        simulationAmountCents: 10000,
        suggestedDescription: 'Compra parcelada',
        suggestedCategoryId: 'cat-ali',
      };
      const c8 = await postAssistant(
        'Posso gastar R$ 100 em 12x no dia 15/11 com 15% de desconto?'
      );
      assert.equal(c8.json.analysis.amountCents, 10000);

      // Caso 9: Pergunta informativa sobre saldo -> sem simulação aceita normalmente
      mockedGeminiPayload = {
        replyText: 'Seu saldo livre é R$ 1.500,00.',
        simulationKind: 'nenhum',
        simulationAmountCents: 0,
      };
      const c9 = await postAssistant('Qual o saldo disponível hoje?');
      assert.equal(c9.json.simulationRejected, undefined);
      assert.equal(c9.json.analysis.amountCents, undefined);

      // Caso 10: Aporte com tipo errado ('despesa') rejeita; com 'reserva' aceita sem sugerir transação
      mockedGeminiPayload = {
        replyText: 'Despesa R$ 200.',
        simulationKind: 'despesa',
        simulationAmountCents: 20000,
      };
      const c10Wrong = await postAssistant('Quero guardar R$ 200 na reserva');
      assert.equal(c10Wrong.json.simulationRejected, true);

      mockedGeminiPayload = {
        replyText: 'Aporte simulado de R$ 200,00.',
        simulationKind: 'reserva',
        simulationAmountCents: 20000,
      };
      const c10Ok = await postAssistant('Quero guardar R$ 200 na reserva');
      assert.equal(c10Ok.json.analysis.amountCents, 20000);
      assert.equal(c10Ok.json.analysis.suggestedDescription, undefined);

      // Caso 11: Compra com tipo errado ('reserva') rejeita
      mockedGeminiPayload = {
        replyText: 'Reserva R$ 60.',
        simulationKind: 'reserva',
        simulationAmountCents: 6000,
      };
      const c11Wrong = await postAssistant('Quero comprar um livro de R$ 60');
      assert.equal(c11Wrong.json.simulationRejected, true);

      // Segurança HTTP: campos extras, data calendário inválida, JSON malformado, payload > 32kb
      const badExtraField = await fetch(`${baseUrl}/api/ai/assistant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Qual meu saldo?', financialContext: ctx, unexpected: true }),
      });
      assert.equal(badExtraField.status, 400);

      const badCalendar = await fetch(`${baseUrl}/api/ai/assistant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: 'Qual meu saldo?',
          financialContext: { ...ctx, referenceDate: '2026-02-30' },
        }),
      });
      assert.equal(badCalendar.status, 400);

      const badJson = await fetch(`${baseUrl}/api/ai/assistant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{json-quebrado',
      });
      assert.equal(badJson.status, 400);

      const hugePayload = await fetch(`${baseUrl}/api/ai/assistant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: 'a'.repeat(40_000),
          financialContext: ctx,
        }),
      });
      assert.equal(hugePayload.status, 413);

      // Status honesto no MVP sem auth plugada
      const statusRes = await fetch(`${baseUrl}/api/ai/status`);
      const statusJson = (await statusRes.json()) as Record<string, unknown>;
      assert.equal(statusJson.authMode, 'local-mvp-unauthenticated');
      assert.equal(statusJson.contextTrust, 'client-reported-unverified');
      assert.equal(statusJson.rateLimitScope, 'in-memory-single-instance');
    }
  );

  // 2) Contrato de autenticação no backend (401 sem sessão / 200 autenticado) e Rate Limiting
  const limitedStore = new InMemoryRateLimitStore({
    windowMs: 60_000,
    maxRequests: 2,
    maxEntries: 12,
  });
  await withTestServer(
    {
      apiKeyOverride: 'fake-key',
      rateLimiter: limitedStore,
      trustProxy: false,
      authenticateRequest: (req) => {
        if (req.headers.authorization === 'Bearer ok-token') {
          return {
            id: 'usr-1',
            email: 'lucas@teto.app',
            role: 'user',
            authProvider: 'jwt-bearer',
          };
        }
        return null;
      },
      geminiClientFactory: () => ({
        models: {
          async generateContent() {
            return {
              text: JSON.stringify({
                replyText: 'Tudo certo.',
                simulationKind: 'nenhum',
                simulationAmountCents: 0,
              }),
            };
          },
        },
      }),
    },
    async (baseUrl) => {
      const ctx = makeSampleFinancialContext();
      const statusRes = await fetch(`${baseUrl}/api/ai/status`);
      const statusJson = (await statusRes.json()) as Record<string, unknown>;
      assert.equal(statusJson.authMode, 'session-verified');
      assert.equal(statusJson.contextTrust, 'client-reported-unverified');

      const unauth = await fetch(`${baseUrl}/api/ai/assistant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Qual meu saldo?', financialContext: ctx }),
      });
      assert.equal(unauth.status, 401);

      // Spoof de X-Forwarded-For não deve burlar rate limit quando trustProxy = false
      const req1 = await fetch(`${baseUrl}/api/ai/assistant`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ok-token',
          'X-Forwarded-For': '10.0.0.1',
        },
        body: JSON.stringify({ prompt: 'Qual meu saldo?', financialContext: ctx }),
      });
      assert.equal(req1.status, 200);
      assert.equal(req1.headers.get('x-ratelimit-remaining'), '1');

      const req2 = await fetch(`${baseUrl}/api/ai/assistant`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ok-token',
          'X-Forwarded-For': '10.0.0.2',
        },
        body: JSON.stringify({ prompt: 'Qual meu saldo?', financialContext: ctx }),
      });
      assert.equal(req2.status, 200);

      const req3 = await fetch(`${baseUrl}/api/ai/assistant`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ok-token',
          'X-Forwarded-For': '10.0.0.3',
        },
        body: JSON.stringify({ prompt: 'Qual meu saldo?', financialContext: ctx }),
      });
      assert.equal(req3.status, 429);
      assert.ok(Number(req3.headers.get('retry-after')) >= 1);
    }
  );

  // 3) Limite máximo de entradas e limpeza de janelas expiradas no InMemoryRateLimitStore
  const bounded = new InMemoryRateLimitStore({ windowMs: 1000, maxRequests: 3, maxEntries: 10 });
  for (let i = 0; i < 25; i++) {
    bounded.consume(`client-${i}`, 1000);
  }
  assert.ok(bounded.size <= 10);
  // Depois da janela expirar, limpeza remove registros obsoletos
  bounded.consume('client-fresh', 5000);
  assert.equal(bounded.size, 1);

  // Validação direta da função pura validateGeminiSimulationResponse
  const interp = interpretAssistantPrompt('Posso comprar algo de R$ 123,45?');
  assert.equal(
    validateGeminiSimulationResponse(interp, {
      simulationKind: 'despesa',
      simulationAmountCents: 12345,
    }).validSimulation,
    true
  );
  assert.equal(
    validateGeminiSimulationResponse(interp, {
      simulationKind: 'despesa',
      simulationAmountCents: 12346,
    }).rejectedDivergence,
    true
  );
});

test('conciliação proporcional entre reserva e metas independe da ordem das metas e exige confirmação quando altera saldos', () => {
  const buildState = (reverseOrder: boolean): WorkspaceState => {
    const goals = [
      {
        id: 'goal-b',
        title: 'Meta B',
        targetCents: 100000,
        savedCents: 30000,
        deadlineLabel: '2027',
        icon: 'flag',
        createdAt: '',
      },
      {
        id: 'goal-a',
        title: 'Meta A',
        targetCents: 100000,
        savedCents: 30000,
        deadlineLabel: '2027',
        icon: 'flag',
        createdAt: '',
      },
      {
        id: 'goal-c',
        title: 'Meta C',
        targetCents: 100000,
        savedCents: 30000,
        deadlineLabel: '2027',
        icon: 'flag',
        createdAt: '',
      },
    ];
    return {
      ...makeEmptyState(),
      reserveMovements: [
        {
          id: 'res-cap',
          type: 'aporte',
          amountCents: 10000, // R$ 100,00 para R$ 900,00 alocados -> rateio 3334 + 3333 + 3333
          date: '2026-11-01',
          description: 'Reserva real',
          createdAt: '',
        },
      ],
      goals: reverseOrder ? [...goals].reverse() : goals,
    };
  };

  const s1 = buildState(false);
  const s2 = buildState(true);

  const p1 = previewGoalReserveReconciliation(s1);
  const p2 = previewGoalReserveReconciliation(s2);
  assert.equal(p1.willModifyBalances, true);
  assert.equal(p1.totalAllocatedAfterCents, 10000);
  assert.equal(p2.totalAllocatedAfterCents, 10000);

  const mapById = (p: ReturnType<typeof previewGoalReserveReconciliation>) =>
    Object.fromEntries(p.goalChanges.map((g) => [g.goalId, g.proposedSavedCents]));

  assert.deepEqual(mapById(p1), mapById(p2));
  assert.deepEqual(mapById(p1), {
    'goal-a': 3334,
    'goal-b': 3333,
    'goal-c': 3333,
  });

  // Bloqueio sem confirmação
  assert.equal(reconcileGoalReserveLedgerOperation(s1, '2026-11-21').ok, false);

  // Aplicação confirmada em ambas ordens produz exatamente os mesmos saldos
  const r1 = reconcileGoalReserveLedgerOperation(s1, '2026-11-21', {
    confirmBalanceAdjustment: true,
  });
  const r2 = reconcileGoalReserveLedgerOperation(s2, '2026-11-21', {
    confirmBalanceAdjustment: true,
  });
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  if (!r1.ok || !r2.ok) return;

  assert.deepEqual(
    Object.fromEntries(r1.state.goals.map((g) => [g.id, g.savedCents])),
    Object.fromEntries(r2.state.goals.map((g) => [g.id, g.savedCents]))
  );
  assert.equal(analyzeReserveGoalConsistency(r1.state).isConsistent, true);
});

test('operações centralizadas protegem auditoria, bloqueiam materialização dupla de recorrências e evitam colisão de IDs', () => {
  let state = makeEmptyState();

  // Criação rápida em lote não pode gerar IDs duplicados
  const generatedIds = new Set<string>();
  for (let i = 0; i < 40; i++) {
    const res = saveTransactionOperation(state, {
      type: 'despesa',
      description: `Lançamento ${i}`,
      amountCents: 100 + i,
      date: '2026-11-21',
      categoryId: 'cat-ali',
      status: 'pago',
    });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(generatedIds.has(res.transaction.id), false);
    generatedIds.add(res.transaction.id);
    state = res.state;
  }

  // Excluir ID inexistente falha
  assert.equal(deleteTransactionOperation(state, { id: 'tx-inexistente', type: 'despesa', description: 'X', amountCents: 100, date: '2026-11-21', categoryId: 'cat-ali', status: 'pago', createdAt: '' }).ok, false);

  // Estornar e tentar excluir original cancelada ou registro de estorno falha (preserva trilha de auditoria)
  const targetTx = state.transactions[0];
  const rev = reverseTransactionOperation(state, targetTx, '2026-11-21');
  assert.equal(rev.ok, true);
  if (!rev.ok) return;
  state = rev.state;
  const cancelledOriginal = state.transactions.find((t) => t.id === targetTx.id)!;
  assert.equal(deleteTransactionOperation(state, cancelledOriginal).ok, false);
  assert.equal(deleteTransactionOperation(state, rev.reversalEntry).ok, false);

  // Recorrência virtual já materializada não pode ser materializada duas vezes
  const recCreated = createRecurringRuleOperation(state, {
    type: 'despesa',
    description: 'Internet Fibra',
    amountCents: 10000,
    categoryId: 'cat-mor',
    budgetKind: 'fixo',
    frequency: 'mensal',
    startDate: '2026-11-10',
    defaultStatus: 'pendente',
    active: true,
  });
  assert.equal(recCreated.ok, true);
  if (!recCreated.ok) return;
  state = recCreated.state;

  const virtualOccurrence = expandTransactionsThroughDate(state, '2026-11-30', '2026-11-01').find(
    (t) => t.recurrenceRuleId === recCreated.rule.id && t.isVirtualRecurring
  );
  assert.ok(virtualOccurrence);

  const matOnce = toggleTransactionStatusOperation(state, virtualOccurrence!);
  assert.equal(matOnce.ok, true);
  if (!matOnce.ok) return;
  state = matOnce.state;

  const matTwice = toggleTransactionStatusOperation(state, virtualOccurrence!);
  assert.equal(matTwice.ok, false);
  const revTwice = reverseTransactionOperation(state, virtualOccurrence!, '2026-11-21');
  assert.equal(revTwice.ok, false);
});

test('recuperação de dados valida datas de recorrência, links quebrados de estorno, skippedKeys, profile e mantém consistência entre views', () => {
  const dirtyState = {
    ...makeEmptyState(),
    transactions: [
      {
        id: 'tx-broken-rev',
        type: 'despesa',
        description: 'Com link quebrado',
        amountCents: 5000,
        date: '2026-11-10',
        categoryId: 'cat-ali',
        status: 'cancelado',
        reversedById: 'rev-inexistente',
        createdAt: '',
      },
    ],
    recurringRules: [
      {
        id: 'rec-invalid-dates',
        type: 'despesa',
        description: 'Fim antes do início',
        amountCents: 5000,
        categoryId: 'cat-mor',
        frequency: 'mensal',
        startDate: '2026-11-20',
        endDate: '2026-11-05',
        defaultStatus: 'pendente',
        active: true,
        createdAt: '',
      },
    ],
    skippedOccurrenceKeys: ['rec-ok::2026-11-10', 123, '   '],
    profile: {
      ...makeEmptyState().profile,
      name: 'A', // inválido (<2 chars)
      monthlyNetIncomeCents: -50, // inválido (<0)
    },
  };

  const inspected = inspectAndRecoverWorkspace(dirtyState);
  assert.equal(inspected.ok, true);
  if (!inspected.ok) return;

  assert.equal(inspected.workspace.recurringRules.length, 0);
  assert.deepEqual(inspected.workspace.skippedOccurrenceKeys, ['rec-ok::2026-11-10']);
  // Link quebrado é limpo sem reativar o lançamento cancelado
  assert.equal(inspected.workspace.transactions[0].status, 'cancelado');
  assert.equal(inspected.workspace.transactions[0].reversedById, undefined);
  assert.ok(inspected.report.rejectedCount >= 3);
  assert.ok(inspected.report.repairedCount >= 3);
  assert.ok(inspected.report.issues.length >= 5);

  // Consistência cruzada entre Motor Financeiro, Evolução Diária e Relatórios
  const lucas = createLucasDemoWorkspace('2026-11-21');
  const endCeiling = calculateDailyCeiling(lucas, '2026-11-01', '2026-11-30', '2026-11-30');
  const evo = calculateDailyEvolution(lucas, '2026-11-01', '2026-11-30');
  assert.equal(evo[evo.length - 1].cumulativeBalanceCents, endCeiling.availableToSpendCents);

  const periodTxs = expandTransactionsThroughDate(lucas, '2026-11-30', '2026-11-01').filter(
    (t) => t.date >= '2026-11-01' && t.date <= '2026-11-30'
  );
  const breakdown = calculateCategoryBreakdown(periodTxs, lucas.categories, 'despesa');
  const breakdownSum = breakdown.reduce((acc, row) => acc + row.totalCents, 0);
  assert.equal(
    breakdownSum,
    endCeiling.periodPaidExpensesCents + endCeiling.periodPendingExpensesCents
  );
});

test('conciliação exige confirmação explícita para TODA alteração estrutural, órfã, duplicada, de saldo ou de ledger', () => {
  const baseGoal = {
    id: 'g-1',
    title: 'Reserva Meta',
    targetCents: 100000,
    savedCents: 10000,
    deadlineLabel: '2027',
    icon: 'flag',
    createdAt: '',
  };
  const validMov = {
    id: 'm-1',
    type: 'aporte' as const,
    amountCents: 10000,
    date: '2026-11-01',
    description: 'Aporte base',
    createdAt: '',
  };
  const validAlloc = {
    id: 'a-1',
    goalId: 'g-1',
    type: 'ajuste_migracao' as const,
    amountCents: 10000,
    date: '2026-11-01',
    description: 'Saldo inicial',
    createdAt: '',
  };

  const scenarios: Array<{
    name: string;
    state: WorkspaceState;
    checkReport: (report: ReturnType<typeof previewGoalReserveReconciliation>) => void;
  }> = [
    {
      name: 'movimentação órfã',
      state: {
        ...makeEmptyState(),
        goals: [baseGoal],
        reserveMovements: [{ ...validMov, goalId: 'g-inexistente' }],
        goalAllocations: [validAlloc],
      },
      checkReport: (r) => {
        assert.equal(r.willModifyBalances, false);
        assert.equal(r.orphanMovementsToUnlink, 1);
        assert.equal(r.movementsToUnlinkCount, 1);
      },
    },
    {
      name: 'alocação órfã',
      state: {
        ...makeEmptyState(),
        goals: [baseGoal],
        reserveMovements: [validMov],
        goalAllocations: [
          validAlloc,
          { ...validAlloc, id: 'a-orphan', goalId: 'g-removida' },
        ],
      },
      checkReport: (r) => {
        assert.equal(r.willModifyBalances, false);
        assert.equal(r.orphanAllocationsToRemove, 1);
        assert.equal(r.allocationsToRemoveCount, 1);
        assert.equal(r.preservedAllocationsCount, 1);
      },
    },
    {
      name: 'alocação duplicada',
      state: {
        ...makeEmptyState(),
        goals: [baseGoal],
        reserveMovements: [validMov],
        goalAllocations: [validAlloc, { ...validAlloc }],
      },
      checkReport: (r) => {
        assert.equal(r.willModifyBalances, false);
        assert.equal(r.duplicateAllocationsToRemove, 1);
        assert.equal(r.allocationsToRemoveCount, 1);
      },
    },
    {
      name: 'referência relatedGoalId órfã',
      state: {
        ...makeEmptyState(),
        goals: [baseGoal],
        reserveMovements: [validMov],
        goalAllocations: [{ ...validAlloc, relatedGoalId: 'g-fantasma' }],
      },
      checkReport: (r) => {
        assert.equal(r.willModifyBalances, false);
        assert.equal(r.relatedRefsToClearCount, 1);
      },
    },
    {
      name: 'criação de ajuste de migração sem alteração de saldo',
      state: {
        ...makeEmptyState(),
        goals: [baseGoal],
        reserveMovements: [validMov],
        goalAllocations: [],
      },
      checkReport: (r) => {
        assert.equal(r.willModifyBalances, false);
        assert.equal(r.ledgerEntriesToCreateCount, 1);
      },
    },
    {
      name: 'redução de saldo',
      state: {
        ...makeEmptyState(),
        goals: [{ ...baseGoal, savedCents: 20000 }],
        reserveMovements: [validMov],
        goalAllocations: [validAlloc],
      },
      checkReport: (r) => {
        assert.equal(r.willModifyBalances, true);
        assert.equal(r.balancesToAdjustCount, 1);
      },
    },
  ];

  for (const scenario of scenarios) {
    const beforeSnapshot = JSON.stringify(scenario.state);
    const preview = previewGoalReserveReconciliation(scenario.state);
    assert.equal(preview.requiresConfirmation, true, `${scenario.name}: deve exigir confirmação`);
    scenario.checkReport(preview);

    // Sem confirmação deve bloquear e preservar estado original
    const rejectedMissing = reconcileGoalReserveLedgerOperation(scenario.state, '2026-11-21');
    assert.equal(rejectedMissing.ok, false, `${scenario.name}: deveria bloquear sem confirmação`);
    assert.equal(JSON.stringify(scenario.state), beforeSnapshot);

    // Com confirmed: false deve bloquear mesmo se confirmBalanceAdjustment: true estiver presente
    const rejectedExplicitFalse = reconcileGoalReserveLedgerOperation(scenario.state, '2026-11-21', {
      confirmed: false,
      confirmBalanceAdjustment: true,
    });
    assert.equal(rejectedExplicitFalse.ok, false, `${scenario.name}: confirmed=false deve bloquear`);
    assert.equal(JSON.stringify(scenario.state), beforeSnapshot);

    // confirmBalanceAdjustment isolado NÃO pode autorizar mudanças estruturais nem ajustes sem redução de saldo
    if (scenario.name !== 'redução de saldo') {
      const rejectedBalanceFlagOnly = reconcileGoalReserveLedgerOperation(
        scenario.state,
        '2026-11-21',
        { confirmBalanceAdjustment: true }
      );
      assert.equal(
        rejectedBalanceFlagOnly.ok,
        false,
        `${scenario.name}: confirmBalanceAdjustment isolado não deve autorizar`
      );
      assert.equal(JSON.stringify(scenario.state), beforeSnapshot);
    }

    // Com confirmed: true aplica corretamente
    const applied = reconcileGoalReserveLedgerOperation(scenario.state, '2026-11-21', {
      confirmed: true,
    });
    assert.equal(applied.ok, true, `${scenario.name}: confirmed=true deveria aplicar`);
    if (!applied.ok) return;
    assert.equal(analyzeReserveGoalConsistency(applied.state).isConsistent, true);
  }
});

test('arquivamento não destrutivo de metas devolve saldo à reserva livre, preserva histórico e bloqueia novas operações na meta arquivada', () => {
  let state = makeEmptyState();

  const resBase = createReserveMovementOperation(state, {
    type: 'aporte',
    amountCents: 50000,
    description: 'Reserva inicial',
    date: '2026-11-01',
  });
  assert.equal(resBase.ok, true);
  if (!resBase.ok) return;
  state = resBase.state;

  const g1Res = createGoalOperation(state, {
    title: 'Viagem',
    targetCents: 100000,
    deadlineLabel: '2027',
    icon: 'flight',
  });
  assert.equal(g1Res.ok, true);
  if (!g1Res.ok) return;
  state = g1Res.state;

  const g2Res = createGoalOperation(state, {
    title: 'Notebook',
    targetCents: 200000,
    deadlineLabel: '2027',
    icon: 'laptop_mac',
  });
  assert.equal(g2Res.ok, true);
  if (!g2Res.ok) return;
  state = g2Res.state;

  // Aporte direto vinculado na meta 1 (cria reserveMovement com goalId + GoalAllocation)
  const contrib1 = createReserveMovementOperation(state, {
    type: 'aporte',
    amountCents: 20000,
    description: 'Aporte Viagem',
    date: '2026-11-05',
    goalId: g1Res.goal.id,
  });
  assert.equal(contrib1.ok, true);
  if (!contrib1.ok) return;
  state = contrib1.state;

  // Transferência da meta 1 -> meta 2 (cria relatedGoalId)
  const transfer1 = transferBetweenGoalsOperation(state, {
    fromGoalId: g1Res.goal.id,
    toGoalId: g2Res.goal.id,
    amountCents: 5000,
    date: '2026-11-06',
  });
  assert.equal(transfer1.ok, true);
  if (!transfer1.ok) return;
  state = transfer1.state;

  const allocsBeforeCount = (state.goalAllocations ?? []).length;
  const archivedRes = archiveGoalOperation(state, g1Res.goal.id, '2026-11-21');
  assert.equal(archivedRes.ok, true);
  if (!archivedRes.ok) return;
  assert.equal(archivedRes.returnedToFreeReserveCents, 15000);
  state = archivedRes.state;

  const archivedGoal = state.goals.find((g) => g.id === g1Res.goal.id)!;
  assert.equal(archivedGoal.isArchived, true);
  assert.ok(archivedGoal.archivedAt);
  assert.equal(archivedGoal.savedCents, 0);

  // Histórico e vínculos preservados integralmente
  assert.equal((state.goalAllocations ?? []).length, allocsBeforeCount + 1);
  assert.equal(state.goalAllocations?.[0].type, 'devolucao_reserva');
  assert.equal(state.goalAllocations?.[0].amountCents, 15000);
  assert.ok(
    state.reserveMovements.some((m) => m.id === contrib1.movement.id && m.goalId === g1Res.goal.id)
  );
  assert.ok(
    state.goalAllocations?.some(
      (a) => a.goalId === g2Res.goal.id && a.relatedGoalId === g1Res.goal.id
    )
  );

  // Reserva total mantida (500 + 200 = 700), alocado apenas na meta ativa (50), livre = 650
  const consistency = analyzeReserveGoalConsistency(state);
  assert.equal(consistency.isConsistent, true);
  assert.equal(consistency.totalReserveCents, 70000);
  assert.equal(consistency.totalAllocatedToGoalsCents, 5000);
  assert.equal(consistency.unallocatedReserveCents, 65000);

  // Bloqueios sobre meta arquivada
  assert.equal(
    contributeToGoalOperation(state, {
      goalId: g1Res.goal.id,
      amountCents: 1000,
      source: 'reserva_livre',
      date: '2026-11-21',
    }).ok,
    false
  );
  assert.equal(
    withdrawFromGoalOperation(state, {
      goalId: g1Res.goal.id,
      amountCents: 1000,
      destination: 'reserva_livre',
      date: '2026-11-21',
    }).ok,
    false
  );
  assert.equal(
    editGoalOperation(state, g1Res.goal.id, {
      title: 'Viagem Editada',
      targetCents: 90000,
      deadlineLabel: '2028',
      icon: 'flag',
    }).ok,
    false
  );
  assert.equal(
    transferBetweenGoalsOperation(state, {
      fromGoalId: g2Res.goal.id,
      toGoalId: g1Res.goal.id,
      amountCents: 1000,
      date: '2026-11-21',
    }).ok,
    false
  );
  assert.equal(
    createReserveMovementOperation(state, {
      type: 'aporte',
      amountCents: 1000,
      description: 'Tentativa em arquivada',
      date: '2026-11-21',
      goalId: g1Res.goal.id,
    }).ok,
    false
  );
  assert.equal(deleteGoalOperation(state, g1Res.goal.id, '2026-11-21').ok, false);
  // Estorno de movimentação vinculada a meta arquivada também deve ser bloqueado
  assert.equal(
    reverseReserveMovementOperation(state, contrib1.movement.id, '2026-11-21').ok,
    false
  );

  // Caso anômalo: meta arquivada com savedCents > 0 dispara issue e é zerada na conciliação
  const anomalousArchived: WorkspaceState = {
    ...state,
    goals: state.goals.map((g) =>
      g.id === g1Res.goal.id ? { ...g, savedCents: 5000 } : g
    ),
  };
  const anomalousConsistency = analyzeReserveGoalConsistency(anomalousArchived);
  assert.equal(anomalousConsistency.isConsistent, false);
  assert.ok(anomalousConsistency.issues.some((i) => i.code === 'ARCHIVED_GOAL_WITH_BALANCE'));
  const reconciledArchived = reconcileGoalReserveLedgerOperation(anomalousArchived, '2026-11-21', {
    confirmed: true,
  });
  assert.equal(reconciledArchived.ok, true);
  if (!reconciledArchived.ok) return;
  assert.equal(
    reconciledArchived.state.goals.find((g) => g.id === g1Res.goal.id)?.savedCents,
    0
  );
  assert.equal(analyzeReserveGoalConsistency(reconciledArchived.state).isConsistent, true);
});

test('estorno auditável da reserva preserva registros, recalcula teto/evolução/reserva e aplica travas de saldo', () => {
  let state = makeEmptyState();
  state.transactions.push({
    id: 'sal-rev-res',
    type: 'receita',
    description: 'Salário',
    amountCents: 300000,
    date: '2026-11-01',
    categoryId: 'cat-sal',
    status: 'pago',
    createdAt: '',
  });

  const gRes = createGoalOperation(state, {
    title: 'Emergência',
    targetCents: 100000,
    deadlineLabel: '2027',
    icon: 'savings',
  });
  assert.equal(gRes.ok, true);
  if (!gRes.ok) return;
  state = gRes.state;

  const aporteLivre = createReserveMovementOperation(state, {
    type: 'aporte',
    amountCents: 40000,
    description: 'Aporte Reserva Livre',
    date: '2026-11-05',
  });
  assert.equal(aporteLivre.ok, true);
  if (!aporteLivre.ok) return;
  state = aporteLivre.state;

  const aporteMeta = createReserveMovementOperation(state, {
    type: 'aporte',
    amountCents: 20000,
    description: 'Aporte Meta Emergência',
    date: '2026-11-10',
    goalId: gRes.goal.id,
  });
  assert.equal(aporteMeta.ok, true);
  if (!aporteMeta.ok) return;
  state = aporteMeta.state;

  assert.equal(calculateReserveBalanceCents(state.reserveMovements), 60000);

  // Estorno via deleteReserveMovementOperation (compatibilidade) preserva registro e ajusta meta
  const revMeta = deleteReserveMovementOperation(state, aporteMeta.movement.id, '2026-11-21');
  assert.equal(revMeta.ok, true);
  if (!revMeta.ok) return;
  state = revMeta.state;

  assert.equal(calculateReserveBalanceCents(state.reserveMovements), 40000);
  assert.equal(state.goals.find((g) => g.id === gRes.goal.id)?.savedCents, 0);
  const originalMov = state.reserveMovements.find((m) => m.id === aporteMeta.movement.id)!;
  assert.equal(originalMov.status, 'cancelado');
  assert.equal(originalMov.reversedById, revMeta.reversalMovement.id);
  assert.equal(revMeta.reversalMovement.isReversal, true);
  assert.equal(revMeta.reversalMovement.relatedMovementId, aporteMeta.movement.id);
  assert.equal(revMeta.reversalMovement.status, 'cancelado');

  // Alocação original preservada + alocação corretiva criada
  const goalAllocs = (state.goalAllocations ?? []).filter((a) => a.goalId === gRes.goal.id);
  assert.equal(goalAllocs.length, 2);
  assert.ok(goalAllocs.some((a) => a.reserveMovementId === aporteMeta.movement.id));
  assert.ok(goalAllocs.some((a) => a.reserveMovementId === revMeta.reversalMovement.id));

  // Teto e Evolução Diária ignoram movimentações canceladas e registros de estorno
  const ceiling = calculateDailyCeiling(state, '2026-11-01', '2026-11-30', '2026-11-21');
  assert.equal(ceiling.availableToSpendCents, 260000);
  const evo = calculateDailyEvolution(state, '2026-11-01', '2026-11-30');
  assert.equal(evo[evo.length - 1].cumulativeBalanceCents, ceiling.availableToSpendCents);

  // Bloqueia re-estorno e estorno do próprio registro de estorno
  assert.equal(reverseReserveMovementOperation(state, aporteMeta.movement.id, '2026-11-21').ok, false);
  assert.equal(
    reverseReserveMovementOperation(state, revMeta.reversalMovement.id, '2026-11-21').ok,
    false
  );

  // Bloqueia estorno se parte da reserva livre já tiver sido alocada na meta (deixaria alocado > reserva)
  const allocToGoal = contributeToGoalOperation(state, {
    goalId: gRes.goal.id,
    amountCents: 30000,
    source: 'reserva_livre',
    date: '2026-11-21',
  });
  assert.equal(allocToGoal.ok, true);
  if (!allocToGoal.ok) return;
  state = allocToGoal.state;

  const blockedOverAlloc = reverseReserveMovementOperation(
    state,
    aporteLivre.movement.id,
    '2026-11-21'
  );
  assert.equal(blockedOverAlloc.ok, false);

  // Bloqueia estorno se já houve resgate e cancelar o aporte deixaria reserva negativa
  let negState = makeEmptyState();
  const ap = createReserveMovementOperation(negState, {
    type: 'aporte',
    amountCents: 10000,
    description: 'Aporte 100',
    date: '2026-11-01',
  });
  assert.equal(ap.ok, true);
  if (!ap.ok) return;
  negState = ap.state;
  const resg = createReserveMovementOperation(negState, {
    type: 'resgate',
    amountCents: 6000,
    description: 'Resgate 60',
    date: '2026-11-02',
  });
  assert.equal(resg.ok, true);
  if (!resg.ok) return;
  negState = resg.state;
  assert.equal(reverseReserveMovementOperation(negState, ap.movement.id, '2026-11-21').ok, false);
});

test('endurecimento da API Express: bloqueio em produção sem auth, fallback único de modelos Gemini, sanitização de categorias e erros', async () => {
  const ctx = makeSampleFinancialContext();

  // 1) Em produção sem authenticateRequest e sem ALLOW_UNAUTHENTICATED_AI_DEMO, bloqueia com 403
  await withTestServer(
    {
      apiKeyOverride: 'fake-prod-key',
      isProductionMode: true,
      allowUnauthenticatedDemoInProduction: false,
      rateLimiter: new InMemoryRateLimitStore({ maxRequests: 20, windowMs: 60_000 }),
    },
    async (baseUrl) => {
      const statusRes = await fetch(`${baseUrl}/api/ai/status`);
      const statusJson = (await statusRes.json()) as Record<string, unknown>;
      assert.equal(statusJson.productionAuthEnforced, true);
      assert.equal(statusJson.demoModeAllowed, false);
      assert.equal(statusJson.mode, 'local-simulator');
      assert.equal(statusJson.contextTrust, 'client-reported-unverified');

      const blockedRes = await fetch(`${baseUrl}/api/ai/assistant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Qual meu saldo?', financialContext: ctx }),
      });
      assert.equal(blockedRes.status, 403);
      const blockedJson = (await blockedRes.json()) as Record<string, unknown>;
      assert.equal(blockedJson.authRequiredInProduction, true);
    }
  );

  // 2) Produção com allowUnauthenticatedDemoInProduction: true permite demo controlada
  await withTestServer(
    {
      apiKeyOverride: 'fake-demo-key',
      isProductionMode: true,
      allowUnauthenticatedDemoInProduction: true,
      rateLimiter: new InMemoryRateLimitStore({ maxRequests: 20, windowMs: 60_000 }),
      geminiClientFactory: () => ({
        models: {
          async generateContent() {
            return {
              text: JSON.stringify({
                replyText: 'Demo autorizada.',
                simulationKind: 'nenhum',
                simulationAmountCents: 0,
              }),
            };
          },
        },
      }),
    },
    async (baseUrl) => {
      const statusRes = await fetch(`${baseUrl}/api/ai/status`);
      const statusJson = (await statusRes.json()) as Record<string, unknown>;
      assert.equal(statusJson.productionAuthEnforced, false);
      assert.equal(statusJson.demoModeAllowed, true);
      assert.equal(statusJson.mode, 'gemini');

      const okRes = await fetch(`${baseUrl}/api/ai/assistant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Qual meu saldo?', financialContext: ctx }),
      });
      assert.equal(okRes.status, 200);
    }
  );

  // 3) Sem GEMINI_API_KEY retorna 503
  await withTestServer(
    {
      apiKeyOverride: null,
      rateLimiter: new InMemoryRateLimitStore({ maxRequests: 20, windowMs: 60_000 }),
    },
    async (baseUrl) => {
      const missingKeyRes = await fetch(`${baseUrl}/api/ai/assistant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Qual meu saldo?', financialContext: ctx }),
      });
      assert.equal(missingKeyRes.status, 503);
      const missingKeyJson = (await missingKeyRes.json()) as Record<string, unknown>;
      assert.equal(missingKeyJson.geminiConfigured, false);
    }
  );

  // 4) Fallback controlado único de modelo (404 no primário -> usa secundário), descarte de categoria receita e validações HTTP
  const calledModels: string[] = [];
  await withTestServer(
    {
      apiKeyOverride: 'secret-test-key-123',
      rateLimiter: new InMemoryRateLimitStore({ maxRequests: 50, windowMs: 60_000 }),
      geminiClientFactory: () => ({
        models: {
          async generateContent({ model }) {
            calledModels.push(model);
            if (model === 'gemini-4-hydrogen') {
              throw new Error('404 NOT_FOUND model unavailable');
            }
            return {
              text: JSON.stringify({
                replyText: 'Simulação válida com fallback.',
                simulationKind: 'despesa',
                simulationAmountCents: 5000,
                suggestedDescription: 'Lanche',
                suggestedCategoryId: 'cat-sal', // categoria de receita não deve ser sugerida como despesa
              }),
            };
          },
        },
      }),
    },
    async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/ai/assistant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Posso gastar R$ 50?', financialContext: ctx }),
      });
      assert.equal(res.status, 200);
      assert.deepEqual(calledModels, ['gemini-4-hydrogen', 'gemini-3.1-flash-lite']);
      const json = (await res.json()) as Record<string, any>;
      assert.equal(json.analysis.amountCents, 5000);
      assert.equal(json.analysis.suggestedCategoryId, undefined);

      // Validações de prompt e history inválidos -> 400
      const emptyPrompt = await fetch(`${baseUrl}/api/ai/assistant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: '   ', financialContext: ctx }),
      });
      assert.equal(emptyPrompt.status, 400);

      const longPrompt = await fetch(`${baseUrl}/api/ai/assistant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'x'.repeat(601), financialContext: ctx }),
      });
      assert.equal(longPrompt.status, 400);

      const badHistory = await fetch(`${baseUrl}/api/ai/assistant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: 'Qual meu saldo?',
          financialContext: ctx,
          history: [{ sender: 'system', text: 'inválido' }],
        }),
      });
      assert.equal(badHistory.status, 400);
    }
  );

  // 5) Erro 401/API_KEY_INVALID não entra em loop de fallback e JSON malformado retorna 502
  const authFailModels: string[] = [];
  await withTestServer(
    {
      apiKeyOverride: 'secret-bad-key-xyz',
      rateLimiter: new InMemoryRateLimitStore({ maxRequests: 20, windowMs: 60_000 }),
      geminiClientFactory: () => ({
        models: {
          async generateContent({ model }) {
            authFailModels.push(model);
            throw new Error('401 API_KEY_INVALID for key secret-bad-key-xyz');
          },
        },
      }),
    },
    async (baseUrl) => {
      const failRes = await fetch(`${baseUrl}/api/ai/assistant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Qual meu saldo?', financialContext: ctx }),
      });
      assert.equal(failRes.status, 502);
      assert.deepEqual(authFailModels, ['gemini-4-hydrogen']);
      const failText = await failRes.text();
      assert.equal(failText.includes('secret-bad-key-xyz'), false);
    }
  );

  await withTestServer(
    {
      apiKeyOverride: 'fake-key-malformed',
      rateLimiter: new InMemoryRateLimitStore({ maxRequests: 20, windowMs: 60_000 }),
      geminiClientFactory: () => ({
        models: {
          async generateContent() {
            return { text: '{nao-eh-json' };
          },
        },
      }),
    },
    async (baseUrl) => {
      const badModelJson = await fetch(`${baseUrl}/api/ai/assistant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Qual meu saldo?', financialContext: ctx }),
      });
      assert.equal(badModelJson.status, 502);
    }
  );
});

test('repositório preserva metas arquivadas, estornos da reserva e repara links quebrados sem reativar cancelados', () => {
  const dirtyReserveState = {
    ...makeEmptyState(),
    version: 2,
    reserveMovements: [
      {
        id: 'r-ok',
        type: 'aporte',
        amountCents: 30000,
        date: '2026-11-01',
        description: 'Reserva ativa',
        createdAt: '',
      },
      {
        id: 'r-cancelled',
        type: 'aporte',
        amountCents: 99000,
        date: '2026-11-02',
        description: 'Aporte estornado com link quebrado',
        status: 'cancelado',
        reversedById: 'rev-sumiu',
        createdAt: '',
      },
    ],
    goals: [
      {
        id: 'g-active',
        title: 'Meta Ativa',
        targetCents: 50000,
        savedCents: 20000,
        deadlineLabel: '2027',
        icon: 'flag',
        createdAt: '',
      },
      {
        id: 'g-archived',
        title: 'Meta Arquivada',
        targetCents: 40000,
        savedCents: 0,
        isArchived: true,
        archivedAt: '2026-11-10T12:00:00Z',
        deadlineLabel: '2026',
        icon: 'flag',
        createdAt: '',
      },
    ],
  };

  const inspected = inspectAndRecoverWorkspace(dirtyReserveState);
  assert.equal(inspected.ok, true);
  if (!inspected.ok) return;

  assert.equal(inspected.workspace.version, 3);
  assert.equal(inspected.workspace.reserveMovements.length, 2);
  const cancelledMov = inspected.workspace.reserveMovements.find((m) => m.id === 'r-cancelled')!;
  assert.equal(cancelledMov.status, 'cancelado');
  assert.equal(cancelledMov.reversedById, undefined);

  const archived = inspected.workspace.goals.find((g) => g.id === 'g-archived')!;
  assert.equal(archived.isArchived, true);
  assert.equal(archived.archivedAt, '2026-11-10T12:00:00Z');
  assert.equal(archived.savedCents, 0);

  // Migração v2->v3 ignorou aporte cancelado de R$ 990 e usou apenas R$ 300 ativo
  assert.equal(calculateReserveBalanceCents(inspected.workspace.reserveMovements), 30000);
  assert.equal(analyzeReserveGoalConsistency(inspected.workspace).isConsistent, true);
});

test('quarentena de reconciliação preserva registros rejeitados sem contagem dupla e sobrevive a backup/recuperação', () => {
  const dirtyState: WorkspaceState = {
    ...makeEmptyState(),
    version: 3,
    goals: [
      {
        id: 'g-real',
        title: 'Viagem 2027',
        targetCents: 200000,
        savedCents: 15000,
        deadlineLabel: '2027',
        icon: 'flight_takeoff',
        createdAt: '2026-11-01T10:00:00Z',
      },
    ],
    reserveMovements: [
      {
        id: 'res-real',
        type: 'aporte',
        amountCents: 30000,
        date: '2026-11-01',
        description: 'Aporte base',
        goalId: 'g-removida-antes',
        createdAt: '2026-11-01T10:00:00Z',
      },
    ],
    goalAllocations: [
      {
        id: 'alloc-keep',
        goalId: 'g-real',
        type: 'aporte_reserva',
        amountCents: 15000,
        date: '2026-11-01',
        description: 'Alocação legítima',
        relatedGoalId: 'g-cross-orphan',
        reserveMovementId: 'res-real',
        createdAt: '2026-11-01T10:00:00Z',
      },
      {
        id: 'alloc-keep', // duplicada!
        goalId: 'g-real',
        type: 'aporte_reserva',
        amountCents: 15000,
        date: '2026-11-01',
        description: 'Cópia duplicada',
        reserveMovementId: 'res-real',
        createdAt: '2026-11-01T10:00:00Z',
      },
      {
        id: 'alloc-orphan',
        goalId: 'g-fantasma',
        type: 'alocacao_livre',
        amountCents: 5000,
        date: '2026-11-02',
        description: 'Alocação órfã histórica',
        createdAt: '2026-11-02T10:00:00Z',
      },
    ],
  };

  // Combinado (redução/ajuste + mudanças estruturais): confirmBalanceAdjustment isolado deve bloquear
  const blocked = reconcileGoalReserveLedgerOperation(dirtyState, '2026-11-21', {
    confirmBalanceAdjustment: true,
  });
  assert.equal(blocked.ok, false);

  const okRes = reconcileGoalReserveLedgerOperation(dirtyState, '2026-11-21', {
    confirmed: true,
  });
  assert.equal(okRes.ok, true);
  if (!okRes.ok) return;

  assert.equal(okRes.quarantinedCount, 4);
  const quarantine = getReconciliationQuarantineEntries(okRes.state);
  assert.equal(quarantine.length, 4);

  const orphanAllocEntry = quarantine.find((q) => q.kind === 'goal_allocation_orphan')!;
  assert.equal(orphanAllocEntry.originalRecordId, 'alloc-orphan');
  assert.equal(orphanAllocEntry.goalId, 'g-fantasma');
  assert.equal(orphanAllocEntry.identifiedAt, '2026-11-21');
  assert.ok(orphanAllocEntry.reason.length > 10);
  assert.equal((orphanAllocEntry.snapshot as { id: string }).id, 'alloc-orphan');

  const dupEntry = quarantine.find((q) => q.kind === 'goal_allocation_duplicate')!;
  assert.equal(dupEntry.originalRecordId, 'alloc-keep');
  assert.equal(dupEntry.correctedRecordId, 'alloc-keep');

  const crossRefEntry = quarantine.find((q) => q.kind === 'goal_allocation_related_goal_orphan')!;
  assert.equal(crossRefEntry.relatedGoalId, 'g-cross-orphan');

  const movLinkEntry = quarantine.find((q) => q.kind === 'reserve_movement_goal_orphan')!;
  assert.equal(movLinkEntry.reserveMovementId, 'res-real');
  assert.equal(movLinkEntry.goalId, 'g-removida-antes');

  // Registros em quarentena nunca são contabilizados no saldo da reserva nem nas metas
  assert.equal(calculateReserveBalanceCents(okRes.state.reserveMovements), 30000);
  assert.equal(okRes.state.goals[0].savedCents, 15000);
  assert.equal(analyzeReserveGoalConsistency(okRes.state).isConsistent, true);

  // Backup e recuperação preservam integralmente a quarentena e relatam campos desconhecidos sem descartar silenciosamente
  const parsedBackup = validateAndParseBackupJson(
    JSON.stringify(okRes.state),
    okRes.state.profile
  );
  assert.equal(parsedBackup.ok, true);
  if (!parsedBackup.ok) return;
  assert.equal(parsedBackup.workspace.reconciliationQuarantine?.length, 4);

  const recoveredWithUnknown = inspectAndRecoverWorkspace({
    ...okRes.state,
    legacyExperimentalFlag: 'keep-audit',
  });
  assert.equal(recoveredWithUnknown.ok, true);
  if (!recoveredWithUnknown.ok) return;
  assert.equal(recoveredWithUnknown.workspace.reconciliationQuarantine?.length, 4);
  assert.ok(recoveredWithUnknown.report.repairedCount >= 1);
  assert.ok(
    recoveredWithUnknown.report.issues.some(
      (i) => i.kind === 'schema' && i.itemId === 'legacyExperimentalFlag'
    )
  );
});

test('correção administrativa de movimentação vinculada a meta arquivada mantém meta arquivada e histórico original intacto', () => {
  let state = makeEmptyState();

  const resBase = createReserveMovementOperation(state, {
    type: 'aporte',
    amountCents: 50000,
    description: 'Reserva Base',
    date: '2026-11-01',
  });
  assert.equal(resBase.ok, true);
  if (!resBase.ok) return;
  state = resBase.state;

  const gArchRes = createGoalOperation(state, {
    title: 'Curso Concluído',
    targetCents: 50000,
    deadlineLabel: '2026',
    icon: 'school',
  });
  assert.equal(gArchRes.ok, true);
  if (!gArchRes.ok) return;
  state = gArchRes.state;

  const gActiveRes = createGoalOperation(state, {
    title: 'Emergência Ativa',
    targetCents: 100000,
    deadlineLabel: '2027',
    icon: 'savings',
  });
  assert.equal(gActiveRes.ok, true);
  if (!gActiveRes.ok) return;
  state = gActiveRes.state;

  const contribArch = createReserveMovementOperation(state, {
    type: 'aporte',
    amountCents: 30000,
    description: 'Aporte Curso',
    date: '2026-11-03',
    goalId: gArchRes.goal.id,
  });
  assert.equal(contribArch.ok, true);
  if (!contribArch.ok) return;
  state = contribArch.state;

  const contribActive = contributeToGoalOperation(state, {
    goalId: gActiveRes.goal.id,
    amountCents: 50000,
    source: 'reserva_livre',
    date: '2026-11-04',
  });
  assert.equal(contribActive.ok, true);
  if (!contribActive.ok) return;
  state = contribActive.state;

  // Transfere R$ 100 da meta arquivada (300->200) para a ativa (500->600); total reserva = 800
  const transferBeforeArch = transferBetweenGoalsOperation(state, {
    fromGoalId: gArchRes.goal.id,
    toGoalId: gActiveRes.goal.id,
    amountCents: 10000,
    date: '2026-11-05',
  });
  assert.equal(transferBeforeArch.ok, true);
  if (!transferBeforeArch.ok) return;
  state = transferBeforeArch.state;

  // Correção administrativa em meta ATIVA deve ser rejeitada
  assert.equal(
    correctArchivedGoalReserveMovementOperation(state, contribArch.movement.id, {
      confirmed: true,
      correctionDate: '2026-11-21',
    }).ok,
    false
  );

  // Arquiva meta 1 (saldo 200 volta para reserva livre; reserva total = 800, ativa = 600, livre = 200)
  const arch = archiveGoalOperation(state, gArchRes.goal.id, '2026-11-10');
  assert.equal(arch.ok, true);
  if (!arch.ok) return;
  state = arch.state;

  // Sem confirmação explícita -> bloqueado
  assert.equal(
    correctArchivedGoalReserveMovementOperation(state, contribArch.movement.id, {
      correctionDate: '2026-11-21',
    }).ok,
    false
  );

  // Se reserva restante (800 - 300 = 500) for menor que metas ativas (600), deve bloquear!
  const blockedUnderCovered = correctArchivedGoalReserveMovementOperation(
    state,
    contribArch.movement.id,
    {
      confirmed: true,
      correctionDate: '2026-11-21',
    }
  );
  assert.equal(blockedUnderCovered.ok, false);

  // Aporte livre adicional de R$ 200 eleva reserva total para R$ 1.000 (1000 - 300 = 700 >= 600 ativo)
  const extraBase = createReserveMovementOperation(state, {
    type: 'aporte',
    amountCents: 20000,
    description: 'Complemento reserva',
    date: '2026-11-15',
  });
  assert.equal(extraBase.ok, true);
  if (!extraBase.ok) return;
  state = extraBase.state;

  const allocSnapshotBefore = JSON.stringify(state.goalAllocations);

  const corrected = correctArchivedGoalReserveMovementOperation(state, contribArch.movement.id, {
    confirmed: true,
    correctionDate: '2026-11-21',
    reason: 'Lançamento lançado em duplicidade',
  });
  assert.equal(corrected.ok, true);
  if (!corrected.ok) return;
  state = corrected.state;

  // Meta permanece arquivada e com savedCents === 0; alocações originais permanecem intactas
  const archivedAfter = state.goals.find((g) => g.id === gArchRes.goal.id)!;
  assert.equal(archivedAfter.isArchived, true);
  assert.equal(archivedAfter.savedCents, 0);
  assert.equal(JSON.stringify(state.goalAllocations), allocSnapshotBefore);

  // Movimento original marcado cancelado + vínculo bidirecional com corretivo
  const origMovAfter = state.reserveMovements.find((m) => m.id === contribArch.movement.id)!;
  assert.equal(origMovAfter.status, 'cancelado');
  assert.equal(origMovAfter.reversedById, corrected.correctiveMovement.id);
  assert.equal(corrected.correctiveMovement.isReversal, true);
  assert.equal(corrected.correctiveMovement.relatedMovementId, contribArch.movement.id);
  assert.equal(corrected.correctiveMovement.status, 'cancelado');

  // Reserva total agora é 70000 (50000 + 20000), ativo = 60000, livre = 10000, 100% consistente
  const consistencyAfter = analyzeReserveGoalConsistency(state);
  assert.equal(consistencyAfter.isConsistent, true);
  assert.equal(consistencyAfter.totalReserveCents, 70000);
  assert.equal(consistencyAfter.totalAllocatedToGoalsCents, 60000);
  assert.equal(consistencyAfter.unallocatedReserveCents, 10000);

  // Bloqueia correção duplicada
  assert.equal(
    correctArchivedGoalReserveMovementOperation(state, contribArch.movement.id, {
      confirmed: true,
      correctionDate: '2026-11-21',
    }).ok,
    false
  );
});

function mustOp<T extends object>(result: { ok: true; state: WorkspaceState } & T | { ok: false; error: string }): WorkspaceState {
  if (!result.ok) {
    assert.fail(result.error);
  }
  return result.state;
}

test('cenários financeiros reais: renda limitada/déficit, parcelamentos + recorrências, imprevisto no meio do ciclo e vencida anterior', () => {
  // 1) Renda limitada com compromissos elevados + receita pendente não confirmada -> teto diário travado em R$ 0,00
  let limitedState = makeEmptyState();
  limitedState = mustOp(
    saveTransactionOperation(limitedState, {
      type: 'receita',
      description: 'Salário parcial recebido',
      amountCents: 140000,
      date: '2026-11-05',
      categoryId: 'cat-sal',
      status: 'pago',
    })
  );
  limitedState = mustOp(
    saveTransactionOperation(limitedState, {
      type: 'receita',
      description: 'Freela pendente (não entrou ainda)',
      amountCents: 90000,
      date: '2026-11-25',
      categoryId: 'cat-sal',
      status: 'pendente',
    })
  );
  limitedState = mustOp(
    saveTransactionOperation(limitedState, {
      type: 'despesa',
      description: 'Aluguel e contas essenciais',
      amountCents: 155000,
      date: '2026-11-10',
      categoryId: 'cat-mor',
      budgetKind: 'fixo',
      status: 'pendente',
    })
  );

  const limitedCeiling = calculateDailyCeiling(limitedState, '2026-11-01', '2026-11-30', '2026-11-21');
  assert.equal(limitedCeiling.isDeficit, true);
  assert.equal(limitedCeiling.availableToSpendCents, -15000);
  assert.equal(limitedCeiling.dailyCeilingCents, 0);
  assert.equal(limitedCeiling.periodPendingRevenuesCents, 90000);
  assert.equal(limitedCeiling.healthStatus, 'critico');

  const limitedRisks = analyzeFinancialRisks(limitedState, limitedCeiling, []);
  assert.ok(limitedRisks.some((r) => r.code === 'DEFICIT'));
  assert.ok(limitedRisks.some((r) => r.code === 'PENDING_REVENUE_DEPENDENCY'));

  // 2) Parcelamentos múltiplos + recorrência + despesa inesperada no meio do ciclo recalcula teto sem duplicação
  let midCycle = makeEmptyState();
  midCycle = mustOp(
    saveTransactionOperation(midCycle, {
      type: 'receita',
      description: 'Salário',
      amountCents: 320000,
      date: '2026-11-05',
      categoryId: 'cat-sal',
      status: 'pago',
    })
  );
  midCycle = mustOp(
    createRecurringRuleOperation(midCycle, {
      type: 'despesa',
      description: 'Aluguel mensal',
      amountCents: 110000,
      categoryId: 'cat-mor',
      budgetKind: 'fixo',
      frequency: 'mensal',
      startDate: '2026-11-08',
      defaultStatus: 'pago',
      active: true,
    })
  );
  midCycle = mustOp(
    createInstallmentsOperation(midCycle, {
      description: 'Notebook Trabalho',
      totalAmountCents: 240000,
      installmentsCount: 6,
      purchaseDate: '2026-11-10',
      firstDueDate: '2026-11-24',
      categoryId: 'cat-mor',
      firstInstallmentPaid: false,
    })
  );

  const beforeUnexpected = calculateDailyCeiling(midCycle, '2026-11-01', '2026-11-30', '2026-11-21');
  // 320000 - 110000 - 40000 (parcela 1/6 neste ciclo) = 170000 livre / 10 dias = 17000
  // Futuros: 5 parcelas futuras (200000) + recorrência de dez/2026 (110000) = 6 compromissos / 310000
  assert.equal(beforeUnexpected.periodInstallmentExpensesCents, 40000);
  assert.equal(beforeUnexpected.futureCommitmentsCount, 6);
  assert.equal(beforeUnexpected.futureCommitmentsCents, 310000);
  assert.equal(beforeUnexpected.dailyCeilingCents, 17000);

  // Despesa inesperada de R$ 500,00 hoje (21/11) reduz teto diário para 12000 (R$ 120,00/dia) e explica queda
  midCycle = mustOp(
    saveTransactionOperation(midCycle, {
      type: 'despesa',
      description: 'Conserto emergencial',
      amountCents: 50000,
      date: '2026-11-21',
      categoryId: 'cat-tra',
      budgetKind: 'livre',
      status: 'pago',
    })
  );

  const afterUnexpected = calculateDailyCeiling(midCycle, '2026-11-01', '2026-11-30', '2026-11-21');
  assert.equal(afterUnexpected.todayExpensesCents, 50000);
  assert.equal(afterUnexpected.availableToSpendCents, 120000);
  assert.equal(afterUnexpected.dailyCeilingCents, 12000);
  assert.ok(afterUnexpected.dailyCarryoverDeltaCents < 0);

  const explanation = buildCeilingExplanation(afterUnexpected, midCycle);
  assert.match(explanation.deltaSummary, /recuou/i);
  assert.ok(explanation.deltaFactors.some((f) => f.includes('500,00')));
  assert.ok(explanation.segregatedNotes.some((n) => n.includes('compromisso(s) futuro(s)')));

  const upcoming = getUpcomingCommitments(midCycle, '2026-11-21', '2026-12-31', 5);
  assert.equal(upcoming.length, 2);
  assert.equal(upcoming[0].date, '2026-11-24');
  assert.equal(upcoming[0].kindLabel, 'Parcela');

  // 3) Despesa pendente vencida de ciclo anterior é rastreada separadamente e eleva alerta para atenção
  let overdueState = makeEmptyState();
  overdueState = mustOp(
    saveTransactionOperation(overdueState, {
      type: 'receita',
      description: 'Salário atual',
      amountCents: 200000,
      date: '2026-11-05',
      categoryId: 'cat-sal',
      status: 'pago',
    })
  );
  overdueState = mustOp(
    saveTransactionOperation(overdueState, {
      type: 'despesa',
      description: 'Fatura antiga esquecida',
      amountCents: 25000,
      date: '2026-10-20',
      categoryId: 'cat-mor',
      budgetKind: 'fixo',
      status: 'pendente',
    })
  );

  const overdueCeiling = calculateDailyCeiling(overdueState, '2026-11-01', '2026-11-30', '2026-11-21');
  assert.equal(overdueCeiling.overduePriorExpensesCount, 1);
  assert.equal(overdueCeiling.overduePriorExpensesCents, 25000);
  assert.equal(overdueCeiling.healthStatus, 'atencao');

  // 4) Cenário ilustrativo calcula R$ 80,00/dia consistentemente via motor real
  const illustrative = getIllustrativeCeilingScenario();
  assert.equal(illustrative.ceiling.dailyCeilingCents, 8000);
  assert.equal(illustrative.ceiling.availableToSpendCents, 80000);
  assert.ok(illustrative.explanation.steps.length >= 6);
});




