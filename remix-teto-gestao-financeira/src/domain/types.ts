export type TransactionType = 'receita' | 'despesa';

export type TransactionStatus = 'pago' | 'pendente' | 'cancelado';

export type RecurrenceFrequency = 'semanal' | 'quinzenal' | 'mensal' | 'anual';

export type PlanTier = 'free' | 'premium';

export type ExpenseBudgetKind = 'livre' | 'fixo';

export interface Category {
  id: string;
  name: string;
  type: TransactionType | 'ambos';
  color: string;
  icon?: string;
  isDefault?: boolean;
}

export interface Transaction {
  id: string;
  type: TransactionType;
  description: string;
  amountCents: number;
  date: string; // YYYY-MM-DD (data efetiva / vencimento)
  occurredAt?: string; // HH:MM ou timestamp ISO quando horário real é conhecido (nunca substituído por createdAt)
  purchaseDate?: string; // YYYY-MM-DD (data original da compra parcelada)
  categoryId: string;
  status: TransactionStatus;
  budgetKind?: ExpenseBudgetKind;
  paymentMethodLabel?: string;
  installmentGroupId?: string;
  installmentNumber?: number;
  totalInstallments?: number;
  recurrenceRuleId?: string;
  occurrenceKey?: string; // `${ruleId}::${YYYY-MM-DD}`
  isVirtualRecurring?: boolean;
  isReversal?: boolean;
  relatedTransactionId?: string; // ID da movimentação original (para estornos)
  reversedById?: string; // ID do estorno vinculado
  notes?: string;
  createdAt: string;
}

export interface RecurringRule {
  id: string;
  type: TransactionType;
  description: string;
  amountCents: number;
  categoryId: string;
  budgetKind?: ExpenseBudgetKind;
  frequency: RecurrenceFrequency;
  startDate: string; // YYYY-MM-DD
  endDate?: string; // YYYY-MM-DD
  defaultStatus: 'pago' | 'pendente';
  active: boolean;
  createdAt: string;
}

export type ReserveMovementType = 'aporte' | 'resgate';

export interface ReserveMovement {
  id: string;
  type: ReserveMovementType;
  amountCents: number;
  date: string; // YYYY-MM-DD
  occurredAt?: string; // HH:MM ou timestamp ISO quando horário real é conhecido
  description: string;
  goalId?: string;
  status?: 'ativo' | 'cancelado';
  isReversal?: boolean;
  relatedMovementId?: string;
  reversedById?: string;
  createdAt: string;
}

export type GoalAllocationType =
  | 'aporte_reserva'
  | 'alocacao_livre'
  | 'transferencia_entrada'
  | 'transferencia_saida'
  | 'devolucao_reserva'
  | 'resgate'
  | 'ajuste_migracao';

export interface GoalAllocation {
  id: string;
  goalId: string;
  type: GoalAllocationType;
  amountCents: number;
  date: string; // YYYY-MM-DD
  occurredAt?: string;
  description: string;
  relatedGoalId?: string;
  reserveMovementId?: string;
  createdAt: string;
}

export type QuarantineRecordKind =
  | 'goal_allocation_orphan'
  | 'goal_allocation_duplicate'
  | 'goal_allocation_related_goal_orphan'
  | 'reserve_movement_goal_orphan';

export interface ReconciliationQuarantineEntry {
  id: string;
  kind: QuarantineRecordKind;
  originalRecordId: string;
  reason: string;
  identifiedAt: string; // YYYY-MM-DD
  reconciledAt: string; // ISO timestamp
  goalId?: string;
  relatedGoalId?: string;
  reserveMovementId?: string;
  correctedRecordId?: string;
  amountCents?: number;
  snapshot: GoalAllocation | ReserveMovement;
}

export interface Goal {
  id: string;
  title: string;
  targetCents: number;
  savedCents: number;
  deadlineLabel: string;
  icon: string;
  isArchived?: boolean;
  archivedAt?: string;
  createdAt: string;
}

export interface BudgetProfile {
  name: string;
  roleLabel: string;
  email: string;
  monthlyNetIncomeCents: number;
  monthlyFixedExpensesCents: number;
  monthlyReserveGoalCents: number;
  emergencyReserveTargetCents: number;
  plan: PlanTier;
  proactiveAlerts: boolean;
  biometricLock: boolean;
  level: number;
}

export interface PeriodSettings {
  cycleClosingDay: number; // 0 = fim do mês calendário; 1..28 = dia de fechamento personalizado
}

export interface WorkspaceState {
  version: number;
  isDemoData: boolean;
  transactions: Transaction[];
  recurringRules: RecurringRule[];
  skippedOccurrenceKeys: string[];
  categories: Category[];
  reserveMovements: ReserveMovement[];
  goals: Goal[];
  goalAllocations?: GoalAllocation[];
  reconciliationQuarantine?: ReconciliationQuarantineEntry[];
  profile: BudgetProfile;
  settings: PeriodSettings;
}

export interface LocalAccount {
  id: string;
  name: string;
  email: string;
  passwordHash: string;
  passwordSalt: string;
  roleLabel: string;
  isDemo: boolean;
}

export interface PublicAccountSummary {
  id: string;
  name: string;
  email: string;
  roleLabel: string;
  isDemo: boolean;
}

export interface AppSession {
  accountId: string;
  rememberMe: boolean;
  authenticatedAt: string;
}

export interface DailyCeilingResult {
  periodStart: string;
  periodEnd: string;
  referenceDate: string;
  totalDaysInPeriod: number;
  remainingDays: number; // Inclui o dia atual
  isPeriodClosed: boolean;
  carryoverBeforePeriodCents: number;
  overduePriorExpensesCents: number; // Despesas pendentes vencidas antes do ciclo atual (sinalizadas para regularização)
  overduePriorExpensesCount: number;
  periodRevenuesCents: number;
  periodPendingRevenuesCents: number;
  periodExpensesCents: number;
  periodFixedExpensesCents: number;
  periodVariableExpensesCents: number;
  periodInstallmentExpensesCents: number;
  periodPaidExpensesCents: number;
  periodPendingExpensesCents: number;
  periodReserveNetCents: number;
  plannedFreeCeilingCents: number;
  availableToSpendCents: number;
  currentCashBalanceCents: number;
  dailyCeilingCents: number; // Truncado em 2 casas decimais; 0 se negativo/insuficiente
  previousDayCeilingCents: number;
  dailyCarryoverDeltaCents: number;
  todayExpensesCents: number;
  todayRevenuesCents: number;
  todayReserveNetCents: number;
  isDeficit: boolean;
  futureCommitmentsCents: number;
  futureCommitmentsCount: number;
  healthStatus: 'saudavel' | 'atencao' | 'critico';
}

export interface CeilingCalculationStep {
  id: string;
  label: string;
  amountCents: number;
  sign: '+' | '-' | '=' | 'info';
  detail: string;
}

export interface CeilingExplanation {
  steps: CeilingCalculationStep[];
  segregatedNotes: string[];
  deltaSummary: string;
  deltaFactors: string[];
  formulaSummary: string;
}

export interface FinancialRiskItem {
  id: string;
  code:
    | 'DEFICIT'
    | 'OVERDUE_PRIOR_EXPENSES'
    | 'TODAY_OVERSPEND'
    | 'PENDING_REVENUE_DEPENDENCY'
    | 'LOW_EMERGENCY_RESERVE'
    | 'HIGH_FUTURE_COMMITMENTS'
    | 'RESERVE_GOAL_DIVERGENCE';
  severity: 'critico' | 'atencao' | 'info';
  title: string;
  description: string;
  metricLabel?: string;
}

export interface UpcomingCommitmentItem {
  id: string;
  description: string;
  date: string;
  amountCents: number;
  categoryId: string;
  categoryName: string;
  kindLabel: string;
  daysUntil: number;
}

export type BillingSubscriptionStatus =
  | 'free'
  | 'preview_demo'
  | 'pending_checkout'
  | 'active_paid';

export interface BillingStatusInfo {
  plan: PlanTier;
  status: BillingSubscriptionStatus;
  gateway: string;
  paymentMethod?: 'pix' | 'cartao' | null;
  gatewayConfigured: boolean;
  trialEndsAt?: string | null;
  honestNotice: string;
}

export interface CategorySummary {
  categoryId: string;
  categoryName: string;
  color: string;
  type: TransactionType | 'ambos';
  totalCents: number;
  paidCents: number;
  pendingCents: number;
  count: number;
  percentage: number;
}

export interface DailyEvolutionPoint {
  date: string;
  label: string;
  revenuesCents: number;
  expensesCents: number;
  cumulativeBalanceCents: number;
  projectedCeilingCents: number;
}

export interface WeeklyConsumptionRow {
  weekNumber: number;
  label: string;
  spentCents: number;
  targetCents: number;
  percentage: number;
  withinLimit: boolean;
  isCurrent: boolean;
}

export interface MicrospendingCategoryItem {
  label: string;
  amountCents: number;
  percentage: number;
}

export interface MicrospendingRadarData {
  hasEnoughData: boolean;
  variableExpensesCount: number;
  totalVariableCents: number;
  peakWindowLabel: string;
  daysWithinCeiling: number;
  estimatedSavingsCents: number;
  items: MicrospendingCategoryItem[];
}

export interface AssistantAnalysis {
  replyText: string;
  decisionTitle?: string;
  amountCents?: number;
  daysImpactText?: string;
  impactBarPercent?: number;
  projectedFreeCents?: number;
  projectedDailyCents?: number;
  decisionSummary?: string;
  suggestedDescription?: string;
  suggestedCategoryId?: string;
}
