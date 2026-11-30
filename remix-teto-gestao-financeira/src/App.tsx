import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { TETO_LOGO_SRC } from './assets/tetoLogo';
import { ConfirmDialog } from './components/ConfirmDialog';
import { DashboardView } from './components/DashboardView';
import { LoginView } from './components/LoginView';
import { QuickRecordView, type QuickRecordDraft } from './components/QuickRecordView';
import type { AppView, ToastNotice } from './components/StitchShell';
import { createDemoWorkspaceForAccount, createEmptyWorkspace } from './data/seedData';
import {
  calculateDailyCeiling,
  expandTransactionsThroughDate,
  sortTransactions,
} from './domain/ceilingEngine';
import {
  addMonthsISO,
  centsToBRL,
  getPeriodRangeForReference,
  getTodayISO,
} from './domain/formatters';
import {
  addCategoryOperation,
  contributeToGoalOperation,
  correctArchivedGoalReserveMovementOperation,
  createGoalOperation,
  createInstallmentsOperation,
  createRecurringRuleOperation,
  createReserveMovementOperation,
  deleteGoalOperation,
  deleteInstallmentGroupOperation,
  deleteRecurringRuleOperation,
  deleteTransactionOperation,
  editGoalOperation,
  previewGoalReserveReconciliation,
  reconcileGoalReserveLedgerOperation,
  removeCategoryOperation,
  reverseReserveMovementOperation,
  reverseTransactionOperation,
  saveTransactionOperation,
  togglePreferenceOperation,
  toggleRecurringRuleOperation,
  toggleTransactionStatusOperation,
  transferBetweenGoalsOperation,
  updateCycleClosingDayOperation,
  updateProfileInfoOperation,
  updateReserveTargetOperation,
  updateReverseBudgetFieldOperation,
  withdrawFromGoalOperation,
  type CreateInstallmentsInput,
  type OperationResult,
  type ReverseBudgetField,
} from './domain/operations';
import type {
  AppSession,
  BillingStatusInfo,
  ExpenseBudgetKind,
  Goal,
  PlanTier,
  PublicAccountSummary,
  RecurringRule,
  ReserveMovement,
  Transaction,
  TransactionType,
  WorkspaceState,
} from './domain/types';
import {
  fetchCurrentSessionFromServer,
  fetchDemoAccountsFromServer,
  importLocalMigrationToServer,
  loginDemoWithServer,
  loginWithServer,
  logoutFromServer,
  previewLocalMigrationOnServer,
  registerWithServer,
  saveWorkspaceToServer,
  updatePlanOnServer,
  type LocalMigrationPreviewItem,
} from './storage/apiClient';
import {
  collectLegacyLocalWorkspacesForMigration,
  getPreservedCorruptedSnapshot,
  markLegacyLocalWorkspaceMigrated,
  type LegacyLocalWorkspaceCandidate,
  type RecoveryReport,
} from './storage/repository';

const AiChatView = lazy(() =>
  import('./components/AiChatView').then((m) => ({ default: m.AiChatView }))
);
const GoalsReserveView = lazy(() =>
  import('./components/GoalsReserveView').then((m) => ({ default: m.GoalsReserveView }))
);
const PlansView = lazy(() =>
  import('./components/PlansView').then((m) => ({ default: m.PlansView }))
);
const ProfileView = lazy(() =>
  import('./components/ProfileView').then((m) => ({ default: m.ProfileView }))
);
const ReportsView = lazy(() =>
  import('./components/ReportsView').then((m) => ({ default: m.ReportsView }))
);
const StatementView = lazy(() =>
  import('./components/StatementView').then((m) => ({ default: m.StatementView }))
);

interface PendingConfirm {
  title: string;
  description: string;
  confirmLabel: string;
  tone: 'danger' | 'warning';
  action: () => void | Promise<void>;
}

type AuthStatus = 'checking' | 'anonymous' | 'authenticated';

function ViewSuspenseFallback() {
  return (
    <div className="min-h-screen bg-[#0B0C10] text-dark-on-surface flex items-center justify-center p-6">
      <div className="flex items-center gap-3 px-4 py-3 rounded-xl bg-dark-surface-variant border border-dark-outline text-xs text-dark-on-surface-variant">
        <span className="material-symbols-outlined text-primary text-lg animate-spin">
          progress_activity
        </span>
        <span>Carregando módulo financeiro...</span>
      </div>
    </div>
  );
}

export default function App() {
  const [authStatus, setAuthStatus] = useState<AuthStatus>('checking');
  const [accounts, setAccounts] = useState<PublicAccountSummary[]>([]);
  const [dbDialect, setDbDialect] = useState<'sqlite' | 'postgres' | null>(null);
  const [session, setSession] = useState<AppSession | null>(null);
  const [state, setState] = useState<WorkspaceState | null>(null);
  const [billingInfo, setBillingInfo] = useState<BillingStatusInfo | null>(null);
  const [recoveryReport, setRecoveryReport] = useState<RecoveryReport | null>(null);

  const [activeView, setActiveView] = useState<AppView>('dashboard');
  const [monthOffset, setMonthOffset] = useState(0);
  const [editingTransaction, setEditingTransaction] = useState<Transaction | null>(null);
  const [quickRecordDraft, setQuickRecordDraft] = useState<QuickRecordDraft | null>(null);
  const [toasts, setToasts] = useState<ToastNotice[]>([]);
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);

  const [legacyCandidates, setLegacyCandidates] = useState<LegacyLocalWorkspaceCandidate[]>([]);
  const [legacyModalOpen, setLegacyModalOpen] = useState(false);
  const [legacyPreviewState, setLegacyPreviewState] = useState<{
    loading: boolean;
    serverHasData: boolean;
    previews: LocalMigrationPreviewItem[];
    importingKey: string | null;
    error: string | null;
  }>({
    loading: false,
    serverHasData: false,
    previews: [],
    importingKey: null,
    error: null,
  });

  const referenceDate = getTodayISO();

  const notifyToast = useCallback((message: string, tone: ToastNotice['tone'] = 'success') => {
    const id = `toast_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    setToasts((prev) => [...prev.slice(-2), { id, message, tone }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((item) => item.id !== id));
    }, 3600);
  }, []);

  const refreshLegacyCandidates = useCallback(
    async (openModalIfFound: boolean) => {
      const candidates = collectLegacyLocalWorkspacesForMigration();
      setLegacyCandidates(candidates);
      if (candidates.length === 0) return;

      setLegacyPreviewState((prev) => ({ ...prev, loading: true, error: null }));
      const previewRes = await previewLocalMigrationOnServer(
        candidates.map((c) => ({
          sourceKey: c.sourceKey,
          accountName: c.accountName,
          accountEmail: c.accountEmail,
          workspace: c.workspace,
        }))
      );
      if (!previewRes.ok) {
        setLegacyPreviewState({
          loading: false,
          serverHasData: false,
          previews: [],
          importingKey: null,
          error: previewRes.error,
        });
        return;
      }

      setLegacyPreviewState({
        loading: false,
        serverHasData: previewRes.serverHasData,
        previews: previewRes.previews,
        importingKey: null,
        error: null,
      });

      if (openModalIfFound) {
        setLegacyModalOpen(true);
      }
    },
    []
  );

  const applyAuthenticatedPayload = useCallback(
    async (
      payload: {
        user: PublicAccountSummary;
        workspace: WorkspaceState;
        billing: BillingStatusInfo;
        dbDialect?: 'sqlite' | 'postgres';
      },
      options?: { checkMigration?: boolean; autoOpenMigrationModal?: boolean }
    ) => {
      setSession({
        accountId: payload.user.id,
        rememberMe: true,
        authenticatedAt: new Date().toISOString(),
      });
      setState(payload.workspace);
      setBillingInfo(payload.billing);
      if (payload.dbDialect) {
        setDbDialect(payload.dbDialect);
      }
      setRecoveryReport(null);
      setEditingTransaction(null);
      setQuickRecordDraft(null);
      setMonthOffset(0);
      setActiveView('dashboard');
      setAuthStatus('authenticated');

      if (options?.checkMigration !== false) {
        void refreshLegacyCandidates(Boolean(options?.autoOpenMigrationModal));
      }
    },
    [refreshLegacyCandidates]
  );

  useEffect(() => {
    let cancelled = false;

    const bootstrapSession = async () => {
      try {
        const accountsPromise = fetchDemoAccountsFromServer().catch(() => ({
          accounts: [] as PublicAccountSummary[],
          dbDialect: null,
        }));
        const sessionPromise = fetchCurrentSessionFromServer().catch(() => null);

        const [accountsInfo, currentSession] = await Promise.all([accountsPromise, sessionPromise]);
        if (cancelled) return;

        setAccounts(accountsInfo.accounts);
        if (accountsInfo.dbDialect) {
          setDbDialect(accountsInfo.dbDialect);
        }

        if (currentSession) {
          await applyAuthenticatedPayload(currentSession, {
            checkMigration: true,
            autoOpenMigrationModal: !currentSession.workspace.isDemoData,
          });
          return;
        }

        const params = new URLSearchParams(window.location.search);
        if (params.get('autostart') === '1') {
          const demoRes = await loginDemoWithServer('demo-lucas', true);
          if (!cancelled && demoRes.ok) {
            await applyAuthenticatedPayload(demoRes.data, {
              checkMigration: true,
              autoOpenMigrationModal: false,
            });
            return;
          }
        }

        if (!cancelled) {
          setAuthStatus('anonymous');
        }
      } catch {
        if (!cancelled) {
          setAuthStatus('anonymous');
        }
      }
    };

    void bootstrapSession();

    return () => {
      cancelled = true;
    };
  }, [applyAuthenticatedPayload]);

  const commitWorkspaceResult = useCallback(
    async <TExtras,>(
      result: OperationResult<TExtras>,
      successMessage: string,
      tone: ToastNotice['tone'] = 'success'
    ): Promise<boolean> => {
      if (!result.ok) {
        notifyToast(result.error, 'error');
        return false;
      }

      if (!session) {
        notifyToast('Sessão expirada. Faça login novamente para salvar alterações.', 'error');
        return false;
      }

      const saveRes = await saveWorkspaceToServer(result.state);
      if (!saveRes.ok) {
        notifyToast(saveRes.error, 'error');
        return false;
      }

      setState(saveRes.workspace);
      if (saveRes.recoveryReport?.hadPartialRecovery) {
        setRecoveryReport(saveRes.recoveryReport);
      }
      notifyToast(successMessage, tone);
      return true;
    },
    [notifyToast, session]
  );

  const cycleClosingDay = state?.settings.cycleClosingDay ?? 0;

  const { start: periodStart, end: periodEnd, label: periodLabel } = useMemo(
    () => getPeriodRangeForReference(referenceDate, monthOffset, cycleClosingDay),
    [referenceDate, monthOffset, cycleClosingDay]
  );

  const ceiling = useMemo(() => {
    if (!state) return null;
    return calculateDailyCeiling(state, periodStart, periodEnd, referenceDate);
  }, [state, periodStart, periodEnd, referenceDate]);

  const allExpandedTransactions = useMemo(() => {
    if (!state) return [];
    const horizon = addMonthsISO(periodEnd, 12);
    return sortTransactions(expandTransactionsThroughDate(state, horizon));
  }, [state, periodEnd]);

  const periodTransactions = useMemo(
    () =>
      allExpandedTransactions.filter(
        (tx) => tx.date >= periodStart && tx.date <= periodEnd
      ),
    [allExpandedTransactions, periodStart, periodEnd]
  );

  const handleNavigate = useCallback((nextView: AppView) => {
    if (nextView !== 'quick-record') {
      setEditingTransaction(null);
      setQuickRecordDraft(null);
    }
    setActiveView(nextView);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }, []);

  // Auth handlers
  const handleAuthenticate = useCallback(
    async (email: string, password: string, rememberMe: boolean) => {
      const result = await loginWithServer(email, password, rememberMe);
      if (!result.ok) {
        return { ok: false as const, error: result.error };
      }
      await applyAuthenticatedPayload(result.data, {
        checkMigration: true,
        autoOpenMigrationModal: !result.data.user.isDemo,
      });
      notifyToast(`Bem-vindo, ${result.data.user.name.split(' ')[0]}!`);
      return { ok: true as const };
    },
    [applyAuthenticatedPayload, notifyToast]
  );

  const handleQuickDemoLogin = useCallback(
    async (accountId: string, rememberMe: boolean) => {
      const result = await loginDemoWithServer(accountId, rememberMe);
      if (!result.ok) {
        notifyToast(result.error, 'error');
        return;
      }
      await applyAuthenticatedPayload(result.data, {
        checkMigration: true,
        autoOpenMigrationModal: false,
      });
      notifyToast(`Acesso rápido ativado: ${result.data.user.name}`);
    },
    [applyAuthenticatedPayload, notifyToast]
  );

  const handleRegister = useCallback(
    async (input: { name: string; email: string; password: string }) => {
      const result = await registerWithServer(input);
      if (!result.ok) {
        return { ok: false as const, error: result.error };
      }
      await applyAuthenticatedPayload(result.data, {
        checkMigration: true,
        autoOpenMigrationModal: true,
      });
      notifyToast('Conta criada e autenticada no servidor com sucesso!');
      return { ok: true as const };
    },
    [applyAuthenticatedPayload, notifyToast]
  );

  const handleImportLegacyCandidate = useCallback(
    async (candidate: LegacyLocalWorkspaceCandidate, mode: 'replace_if_empty' | 'overwrite_with_local') => {
      setLegacyPreviewState((prev) => ({
        ...prev,
        importingKey: candidate.sourceKey,
        error: null,
      }));
      const res = await importLocalMigrationToServer(candidate.workspace, mode);
      if (!res.ok) {
        setLegacyPreviewState((prev) => ({
          ...prev,
          importingKey: null,
          error: res.error,
        }));
        notifyToast(res.error, 'error');
        return;
      }

      markLegacyLocalWorkspaceMigrated(candidate.sourceKey);
      setState(res.workspace);
      if (res.report?.hadPartialRecovery) {
        setRecoveryReport(res.report);
      }
      const remaining = collectLegacyLocalWorkspacesForMigration();
      setLegacyCandidates(remaining);
      setLegacyPreviewState((prev) => ({
        ...prev,
        importingKey: null,
        serverHasData: true,
        previews: prev.previews.filter((p) => p.sourceKey !== candidate.sourceKey),
      }));
      if (remaining.length === 0) {
        setLegacyModalOpen(false);
      }
      notifyToast('Dados locais importados para sua conta no servidor!');
    },
    [notifyToast]
  );

  // QuickRecord handlers
  const handleSaveSingleOrEdit = useCallback(
    async (payload: {
      editingId?: string;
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
    }) => {
      if (!state) return;
      const result = saveTransactionOperation(state, {
        ...payload,
        editingSnapshot: editingTransaction,
      });
      const ok = await commitWorkspaceResult(
        result,
        payload.editingId
          ? 'Movimentação atualizada e teto recalculado!'
          : `${payload.type === 'receita' ? 'Receita' : 'Despesa'} registrada e teto atualizado!`
      );
      if (ok) {
        setEditingTransaction(null);
        setQuickRecordDraft(null);
        setActiveView('dashboard');
      }
    },
    [commitWorkspaceResult, editingTransaction, state]
  );

  const handleSaveInstallments = useCallback(
    async (input: CreateInstallmentsInput) => {
      if (!state) return;
      const result = createInstallmentsOperation(state, input);
      const ok = await commitWorkspaceResult(
        result,
        `Compra parcelada em ${input.installmentsCount}x registrada!`
      );
      if (ok) {
        setEditingTransaction(null);
        setQuickRecordDraft(null);
        setActiveView('dashboard');
      }
    },
    [commitWorkspaceResult, state]
  );

  const handleSaveRecurringRule = useCallback(
    async (ruleInput: Omit<RecurringRule, 'id' | 'createdAt'>) => {
      if (!state) return;
      const result = createRecurringRuleOperation(state, ruleInput);
      const ok = await commitWorkspaceResult(result, 'Recorrência criada e aplicada ao período!');
      if (ok) {
        setEditingTransaction(null);
        setQuickRecordDraft(null);
        setActiveView('dashboard');
      }
    },
    [commitWorkspaceResult, state]
  );

  const handleRequestDeleteTransaction = useCallback(
    (tx: Transaction) => {
      if (!state) return;
      setPendingConfirm({
        title: tx.occurrenceKey ? 'Excluir ocorrência recorrente' : 'Excluir movimentação',
        description: tx.occurrenceKey
          ? `Deseja remover apenas esta ocorrência de "${tx.description}" (${centsToBRL(
              tx.amountCents
            )}) deste ciclo? As demais ocorrências futuras serão preservadas.`
          : `Tem certeza que deseja excluir "${tx.description}" (${centsToBRL(
              tx.amountCents
            )})? O teto diário será recalculado automaticamente.`,
        confirmLabel: 'Excluir',
        tone: 'danger',
        action: async () => {
          const result = deleteTransactionOperation(state, tx);
          if (await commitWorkspaceResult(result, 'Movimentação removida e teto recalculado.')) {
            setEditingTransaction(null);
            if (activeView === 'quick-record') {
              setActiveView('dashboard');
            }
          }
        },
      });
    },
    [activeView, commitWorkspaceResult, state]
  );

  const handleRequestDeleteInstallmentGroup = useCallback(
    (groupId: string, label: string) => {
      if (!state) return;
      setPendingConfirm({
        title: 'Excluir parcelamento completo',
        description: `Deseja remover todas as parcelas de "${label}" que não foram estornadas? O teto dos ciclos afetados será recalculado.`,
        confirmLabel: 'Excluir Parcelamento',
        tone: 'danger',
        action: async () => {
          const result = deleteInstallmentGroupOperation(state, groupId);
          const msg = result.ok
            ? result.preservedReversedCount > 0
              ? `${result.removedCount} parcela(s) removida(s); ${result.preservedReversedCount} registro(s) estornado(s) mantido(s) para auditoria.`
              : 'Parcelamento removido e teto recalculado.'
            : '';
          if (await commitWorkspaceResult(result, msg)) {
            setEditingTransaction(null);
            if (activeView === 'quick-record') {
              setActiveView('dashboard');
            }
          }
        },
      });
    },
    [activeView, commitWorkspaceResult, state]
  );

  const handleToggleTransactionStatus = useCallback(
    (tx: Transaction) => {
      if (!state) return;
      const result = toggleTransactionStatusOperation(state, tx);
      const msg =
        result.ok && result.nextStatus === 'pago'
          ? 'Marcado como pago/recebido.'
          : 'Marcado como pendente.';
      void commitWorkspaceResult(result, msg);
    },
    [commitWorkspaceResult, state]
  );

  const handleRequestReverseTransaction = useCallback(
    (tx: Transaction) => {
      if (!state) return;
      if (tx.status === 'cancelado' || tx.isReversal || tx.reversedById) {
        notifyToast('Este lançamento já está estornado ou cancelado.', 'warning');
        return;
      }
      setPendingConfirm({
        title: 'Estornar lançamento',
        description: `Ao estornar "${tx.description}" (${centsToBRL(
          tx.amountCents
        )}), o registro será cancelado e um lançamento de estorno ficará registrado no histórico para auditoria.`,
        confirmLabel: 'Confirmar Estorno',
        tone: 'warning',
        action: async () => {
          const result = reverseTransactionOperation(state, tx, referenceDate);
          await commitWorkspaceResult(result, 'Movimentação estornada com registro no extrato.');
        },
      });
    },
    [commitWorkspaceResult, notifyToast, referenceDate, state]
  );

  const handleToggleRecurringRule = useCallback(
    (ruleId: string) => {
      if (!state) return;
      const result = toggleRecurringRuleOperation(state, ruleId);
      void commitWorkspaceResult(result, 'Status da recorrência atualizado.');
    },
    [commitWorkspaceResult, state]
  );

  const handleRequestDeleteRecurringRule = useCallback(
    (rule: RecurringRule) => {
      if (!state) return;
      setPendingConfirm({
        title: 'Excluir regra recorrente',
        description: `Deseja excluir a recorrência "${rule.description}"? As ocorrências futuras deixarão de ser projetadas.`,
        confirmLabel: 'Excluir Regra',
        tone: 'danger',
        action: async () => {
          const result = deleteRecurringRuleOperation(state, rule.id);
          await commitWorkspaceResult(result, 'Regra recorrente excluída.');
        },
      });
    },
    [commitWorkspaceResult, state]
  );

  // Goals & Reserve handlers
  const handleAddReserveMovement = useCallback(
    (payload: {
      type: 'aporte' | 'resgate';
      amountCents: number;
      description: string;
      date: string;
      occurredAt?: string;
      goalId?: string;
    }) => {
      if (!state) return;
      const result = createReserveMovementOperation(state, payload);
      void commitWorkspaceResult(
        result,
        payload.type === 'aporte'
          ? `Aporte de ${centsToBRL(payload.amountCents)} adicionado à reserva!`
          : `Resgate de ${centsToBRL(payload.amountCents)} devolvido ao teto!`
      );
    },
    [commitWorkspaceResult, state]
  );

  const handleRequestDeleteReserveMovement = useCallback(
    (mov: ReserveMovement) => {
      if (!state) return;
      const existingAllocForMov = (state.goalAllocations ?? []).find(
        (a) => a.reserveMovementId === mov.id
      );
      const linkedGoalId = mov.goalId ?? existingAllocForMov?.goalId;
      const linkedGoal = linkedGoalId
        ? state.goals.find((g) => g.id === linkedGoalId)
        : undefined;

      if (linkedGoal?.isArchived) {
        setPendingConfirm({
          title: 'Correção administrativa (meta arquivada)',
          description: `A movimentação "${mov.description}" (${centsToBRL(
            mov.amountCents
          )}) está vinculada à meta arquivada "${linkedGoal.title}". Deseja aplicar uma correção administrativa explícita? A meta permanecerá arquivada com suas alocações originais intactas e apenas o saldo da reserva livre será ajustado com registro corretivo vinculado.`,
          confirmLabel: 'Confirmar Correção Administrativa',
          tone: 'warning',
          action: async () => {
            const result = correctArchivedGoalReserveMovementOperation(state, mov.id, {
              confirmed: true,
              correctionDate: referenceDate,
            });
            await commitWorkspaceResult(
              result,
              'Correção administrativa aplicada mantendo a meta arquivada e o histórico preservado.'
            );
          },
        });
        return;
      }

      setPendingConfirm({
        title: 'Estornar movimentação da reserva',
        description: `Deseja estornar "${mov.description}" (${centsToBRL(
          mov.amountCents
        )})? O registro original será marcado como cancelado e um lançamento de estorno será gravado para auditoria.`,
        confirmLabel: 'Estornar',
        tone: 'warning',
        action: async () => {
          const result = reverseReserveMovementOperation(state, mov.id, referenceDate);
          await commitWorkspaceResult(
            result,
            'Movimentação da reserva estornada mantendo a trilha de auditoria.'
          );
        },
      });
    },
    [commitWorkspaceResult, referenceDate, state]
  );

  const handleCreateGoal = useCallback(
    (payload: { title: string; targetCents: number; deadlineLabel: string; icon: string }) => {
      if (!state) return;
      const result = createGoalOperation(state, payload);
      void commitWorkspaceResult(result, `Meta "${payload.title.trim()}" criada!`);
    },
    [commitWorkspaceResult, state]
  );

  const handleEditGoal = useCallback(
    (
      goalId: string,
      payload: { title: string; targetCents: number; deadlineLabel: string; icon: string }
    ) => {
      if (!state) return;
      const result = editGoalOperation(state, goalId, payload);
      void commitWorkspaceResult(result, `Meta "${payload.title.trim()}" atualizada!`);
    },
    [commitWorkspaceResult, state]
  );

  const handleContributeToGoal = useCallback(
    (input: {
      goalId: string;
      amountCents: number;
      source: 'teto_livre' | 'reserva_livre';
      date?: string;
      occurredAt?: string;
    }) => {
      if (!state) return;
      const result = contributeToGoalOperation(state, {
        ...input,
        date: input.date ?? referenceDate,
      });
      void commitWorkspaceResult(
        result,
        input.source === 'teto_livre'
          ? `+${centsToBRL(input.amountCents)} aportados na reserva e alocados na meta!`
          : `+${centsToBRL(input.amountCents)} alocados da reserva livre para a meta!`
      );
    },
    [commitWorkspaceResult, referenceDate, state]
  );

  const handleWithdrawFromGoal = useCallback(
    (input: {
      goalId: string;
      amountCents: number;
      destination: 'reserva_livre' | 'teto_livre';
      date?: string;
      occurredAt?: string;
    }) => {
      if (!state) return;
      const result = withdrawFromGoalOperation(state, {
        ...input,
        date: input.date ?? referenceDate,
      });
      void commitWorkspaceResult(
        result,
        input.destination === 'reserva_livre'
          ? `${centsToBRL(input.amountCents)} devolvidos da meta para a reserva livre.`
          : `${centsToBRL(input.amountCents)} resgatados da meta para o teto livre!`
      );
    },
    [commitWorkspaceResult, referenceDate, state]
  );

  const handleTransferBetweenGoals = useCallback(
    (input: {
      fromGoalId: string;
      toGoalId: string;
      amountCents: number;
      date?: string;
      occurredAt?: string;
    }) => {
      if (!state) return;
      const result = transferBetweenGoalsOperation(state, {
        ...input,
        date: input.date ?? referenceDate,
      });
      void commitWorkspaceResult(
        result,
        `${centsToBRL(input.amountCents)} transferidos entre metas sem alterar a reserva total.`
      );
    },
    [commitWorkspaceResult, referenceDate, state]
  );

  const handleReconcileGoalReserve = useCallback(() => {
    if (!state) return;
    const preview = previewGoalReserveReconciliation(state);
    if (!preview.requiresConfirmation) {
      notifyToast('Reserva e metas já estão conciliadas e consistentes.', 'success');
      return;
    }

    const details: string[] = [];
    if (preview.willModifyBalances) {
      details.push(
        `O total alocado nas metas será ajustado proporcionalmente de ${centsToBRL(
          preview.totalAllocatedBeforeCents
        )} para ${centsToBRL(preview.totalAllocatedAfterCents)} (reserva real: ${centsToBRL(
          preview.totalReserveCents
        )}) em ${preview.balancesToAdjustCount} meta(s).`
      );
    } else {
      details.push(
        'Os saldos das metas serão mantidos; apenas vínculos e histórico serão sincronizados.'
      );
    }
    if (preview.movementsToUnlinkCount > 0) {
      details.push(
        `${preview.movementsToUnlinkCount} vínculo(s) órfão(s) na reserva serão desfeitos mantendo o valor total.`
      );
    }
    if (preview.allocationsToRemoveCount > 0) {
      details.push(
        `${preview.allocationsToRemoveCount} registro(s) órfão(s)/duplicado(s) no histórico de metas serão isolados em quarentena auditável sem perda do registro original.`
      );
    }
    if (preview.relatedRefsToClearCount > 0) {
      details.push(
        `${preview.relatedRefsToClearCount} referência(s) cruzada(s) quebrada(s) serão corrigidas mantendo a referência original em quarentena.`
      );
    }
    if (preview.ledgerEntriesToCreateCount > 0) {
      details.push(
        `${preview.ledgerEntriesToCreateCount} lançamento(s) de ajuste de histórico serão criados, preservando ${preview.preservedAllocationsCount} registro(s) válido(s).`
      );
    }

    setPendingConfirm({
      title: preview.willModifyBalances
        ? 'Confirmar ajuste proporcional nas metas'
        : 'Confirmar conciliação de reserva e metas',
      description: `${details.join(' ')} Deseja aplicar esta conciliação?`,
      confirmLabel: 'Aplicar Conciliação',
      tone: 'warning',
      action: async () => {
        const result = reconcileGoalReserveLedgerOperation(state, referenceDate, {
          confirmed: true,
        });
        await commitWorkspaceResult(
          result,
          'Conciliação entre reserva geral e metas concluída com segurança!'
        );
      },
    });
  }, [commitWorkspaceResult, notifyToast, referenceDate, state]);

  const handleRequestDeleteGoal = useCallback(
    (goal: Goal) => {
      if (!state) return;
      setPendingConfirm({
        title: 'Arquivar meta financeira',
        description:
          goal.savedCents > 0
            ? `Deseja arquivar a meta "${goal.title}"? Os ${centsToBRL(
                goal.savedCents
              )} acumulados voltarão para a reserva livre e todo o histórico será preservado para auditoria.`
            : `Deseja arquivar a meta "${goal.title}"? Todo o histórico de movimentações será preservado.`,
        confirmLabel: 'Arquivar Meta',
        tone: 'warning',
        action: async () => {
          const result = deleteGoalOperation(state, goal.id, referenceDate);
          await commitWorkspaceResult(
            result,
            goal.savedCents > 0
              ? 'Meta arquivada com histórico preservado. O saldo voltou para a reserva livre.'
              : 'Meta arquivada com histórico preservado.'
          );
        },
      });
    },
    [commitWorkspaceResult, referenceDate, state]
  );

  const handleUpdateReserveTarget = useCallback(
    (targetCents: number) => {
      if (!state) return;
      const result = updateReserveTargetOperation(state, targetCents);
      void commitWorkspaceResult(
        result,
        `Objetivo da reserva atualizado para ${centsToBRL(targetCents)}.`
      );
    },
    [commitWorkspaceResult, state]
  );

  const handleUpdateClosingDay = useCallback(
    (closingDay: number) => {
      if (!state) return;
      const result = updateCycleClosingDayOperation(state, closingDay);
      void commitWorkspaceResult(
        result,
        closingDay === 0
          ? 'Ciclo alterado para mês calendário.'
          : `Fechamento do ciclo configurado para dia ${closingDay}.`
      );
    },
    [commitWorkspaceResult, state]
  );

  // Plans handler (authoritative server billing endpoint)
  const handleSelectPlan = useCallback(
    async (plan: PlanTier, paymentMethod?: 'pix' | 'cartao') => {
      if (!state) return;
      const res = await updatePlanOnServer(plan, paymentMethod);
      if (!res.ok) {
        notifyToast(res.error, 'error');
        return;
      }
      setBillingInfo(res.billing);
      if (res.workspace) {
        setState(res.workspace);
      } else {
        setState((prev) =>
          prev ? { ...prev, profile: { ...prev.profile, plan: res.billing.plan } } : prev
        );
      }
      if (res.billing.status === 'pending_checkout') {
        notifyToast(res.billing.honestNotice, 'warning');
      } else if (res.billing.plan === 'premium') {
        notifyToast(
          `Plano Premium (Preview Demo) ativado via ${paymentMethod === 'cartao' ? 'Cartão' : 'Pix'}!`
        );
      } else {
        notifyToast('Plano alterado para Gratuito.');
      }
    },
    [notifyToast, state]
  );

  // Profile & Reverse Budget Sync
  const handleUpdateProfileInfo = useCallback(
    (payload: { name: string; roleLabel: string; emergencyReserveTargetCents: number }) => {
      if (!state) return;
      const result = updateProfileInfoOperation(state, payload);
      void commitWorkspaceResult(result, 'Dados do perfil atualizados!');
    },
    [commitWorkspaceResult, state]
  );

  const handleUpdateBudgetField = useCallback(
    (field: ReverseBudgetField, valueCents: number) => {
      if (!state) return;
      const result = updateReverseBudgetFieldOperation(state, {
        field,
        valueCents,
        periodStart,
        periodEnd,
        referenceDate,
      });
      void commitWorkspaceResult(result, 'Orçamento reverso atualizado e Teto recalculado!');
    },
    [commitWorkspaceResult, periodEnd, periodStart, referenceDate, state]
  );

  const handleTogglePreference = useCallback(
    (pref: 'proactiveAlerts' | 'biometricLock', value: boolean) => {
      if (!state) return;
      const result = togglePreferenceOperation(state, pref, value);
      void commitWorkspaceResult(
        result,
        pref === 'proactiveAlerts'
          ? value
            ? 'Alertas proativos ativados.'
            : 'Alertas proativos desativados.'
          : value
          ? 'Bloqueio biométrico ativado.'
          : 'Bloqueio biométrico desativado.'
      );
    },
    [commitWorkspaceResult, state]
  );

  const handleAddCategory = useCallback(
    (payload: { name: string; type: TransactionType | 'ambos'; color: string; icon: string }) => {
      if (!state) return;
      const result = addCategoryOperation(state, payload);
      void commitWorkspaceResult(result, `Categoria "${payload.name.trim()}" adicionada!`);
    },
    [commitWorkspaceResult, state]
  );

  const handleRemoveCategory = useCallback(
    (categoryId: string) => {
      if (!state) return;
      const result = removeCategoryOperation(state, categoryId);
      void commitWorkspaceResult(
        result,
        'Categoria removida. Lançamentos e regras movidos para categoria alternativa.'
      );
    },
    [commitWorkspaceResult, state]
  );

  const handleExportBackup = useCallback(() => {
    if (!state) return;
    const blob = new Blob([JSON.stringify(state, null, 2)], {
      type: 'application/json;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `teto-finance-backup-${referenceDate}.json`;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    URL.revokeObjectURL(url);
    notifyToast('Backup JSON exportado!');
  }, [notifyToast, referenceDate, state]);

  const handleDownloadRawSnapshot = useCallback(() => {
    if (!session) return;
    const raw = getPreservedCorruptedSnapshot(session.accountId);
    if (!raw) {
      notifyToast('Nenhum snapshot bruto preservado encontrado para esta conta.', 'warning');
      return;
    }
    const blob = new Blob([raw], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `teto-snapshot-bruto-${session.accountId}-${referenceDate}.json`;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    URL.revokeObjectURL(url);
    notifyToast('Snapshot bruto exportado para análise!');
  }, [notifyToast, referenceDate, session]);

  const handleRestoreBackup = useCallback(
    async (restoredWorkspace: WorkspaceState) => {
      if (!session) return;
      const saveRes = await saveWorkspaceToServer(restoredWorkspace);
      if (!saveRes.ok) {
        notifyToast(saveRes.error, 'error');
        return;
      }
      setState(saveRes.workspace);
      setRecoveryReport(saveRes.recoveryReport ?? null);
      setEditingTransaction(null);
      setQuickRecordDraft(null);
      setMonthOffset(0);
      notifyToast('Backup restaurado no servidor e Teto recalculado!');
    },
    [notifyToast, session]
  );

  const handleRequestResetDemo = useCallback(() => {
    if (!session || !state) return;
    setPendingConfirm({
      title: 'Restaurar dados demonstrativos',
      description:
        'Seus lançamentos atuais desta conta no servidor serão substituídos pelos dados originais de demonstração.',
      confirmLabel: 'Restaurar Demo',
      tone: 'warning',
      action: async () => {
        const demoWorkspace = createDemoWorkspaceForAccount(session.accountId);
        demoWorkspace.profile = {
          ...demoWorkspace.profile,
          email: state.profile.email,
          plan: state.profile.plan,
        };
        const saveRes = await saveWorkspaceToServer(demoWorkspace);
        if (!saveRes.ok) {
          notifyToast(saveRes.error, 'error');
          return;
        }
        setState(saveRes.workspace);
        setRecoveryReport(null);
        setMonthOffset(0);
        setActiveView('dashboard');
        notifyToast('Dados de demonstração restaurados no servidor!');
      },
    });
  }, [notifyToast, session, state]);

  const handleRequestResetEmpty = useCallback(() => {
    if (!session || !state) return;
    setPendingConfirm({
      title: 'Zerar carteira e começar do zero',
      description:
        'Todas as movimentações, metas e reservas desta conta serão removidas para você iniciar um planejamento do zero.',
      confirmLabel: 'Zerar Tudo',
      tone: 'danger',
      action: async () => {
        const empty = createEmptyWorkspace({
          name: state.profile.name,
          email: state.profile.email,
          roleLabel: state.profile.roleLabel,
        });
        empty.profile.plan = state.profile.plan;
        empty.profile.proactiveAlerts = state.profile.proactiveAlerts;
        empty.profile.biometricLock = state.profile.biometricLock;

        const saveRes = await saveWorkspaceToServer(empty);
        if (!saveRes.ok) {
          notifyToast(saveRes.error, 'error');
          return;
        }
        setState(saveRes.workspace);
        setRecoveryReport(null);
        setMonthOffset(0);
        setActiveView('dashboard');
        notifyToast('Carteira zerada com sucesso.');
      },
    });
  }, [notifyToast, session, state]);

  const handleRequestLogout = useCallback(() => {
    setPendingConfirm({
      title: 'Sair da conta',
      description:
        'Seus dados permanecem salvos com segurança no servidor. Deseja retornar à tela de login?',
      confirmLabel: 'Sair',
      tone: 'warning',
      action: async () => {
        await logoutFromServer();
        setSession(null);
        setState(null);
        setBillingInfo(null);
        setRecoveryReport(null);
        setEditingTransaction(null);
        setQuickRecordDraft(null);
        setLegacyModalOpen(false);
        setMonthOffset(0);
        setActiveView('dashboard');
        setAuthStatus('anonymous');
      },
    });
  }, []);

  if (authStatus === 'checking') {
    return (
      <div className="min-h-screen bg-[#0B0C10] text-dark-on-surface flex items-center justify-center p-6">
        <div className="w-full max-w-xs p-6 rounded-2xl bg-dark-surface-variant border border-dark-outline text-center space-y-4 shadow-2xl">
          <div className="w-16 h-16 mx-auto rounded-2xl bg-white p-2 flex items-center justify-center shadow-lg">
            <img src={TETO_LOGO_SRC} alt="Logo Teto Finance" className="w-full h-full object-contain" />
          </div>
          <div className="space-y-1">
            <h1 className="font-headline text-lg font-extrabold tracking-tight text-dark-on-surface">
              TETO Finance
            </h1>
            <p className="text-xs text-dark-on-surface-variant flex items-center justify-center gap-2">
              <span className="material-symbols-outlined text-primary text-base animate-spin">
                progress_activity
              </span>
              <span>Validando sessão no servidor...</span>
            </p>
          </div>
        </div>
      </div>
    );
  }

  if (!session || !state || !ceiling || authStatus === 'anonymous') {
    return (
      <LoginView
        accounts={accounts}
        dbDialect={dbDialect}
        onAuthenticate={handleAuthenticate}
        onQuickDemoLogin={handleQuickDemoLogin}
        onRegister={handleRegister}
      />
    );
  }

  return (
    <>
      {activeView === 'dashboard' && (
        <DashboardView
          state={state}
          ceiling={ceiling}
          periodLabel={periodLabel}
          monthOffset={monthOffset}
          referenceDate={referenceDate}
          periodTransactions={periodTransactions}
          onChangeMonthOffset={setMonthOffset}
          onUpdateClosingDay={handleUpdateClosingDay}
          onNavigate={handleNavigate}
          onOpenScanner={() => {
            setEditingTransaction(null);
            setQuickRecordDraft({ openScanner: true, type: 'despesa' });
            setActiveView('quick-record');
          }}
          onEditTransaction={(tx) => {
            setQuickRecordDraft(null);
            setEditingTransaction(tx);
            setActiveView('quick-record');
          }}
          onNotifyToast={notifyToast}
          toasts={toasts}
        />
      )}

      {activeView === 'quick-record' && (
        <QuickRecordView
          categories={state.categories}
          existingTransactions={state.transactions}
          ceiling={ceiling}
          editingTransaction={editingTransaction}
          initialDraft={quickRecordDraft}
          onNavigate={handleNavigate}
          onSaveSingleOrEdit={handleSaveSingleOrEdit}
          onSaveInstallments={handleSaveInstallments}
          onSaveRecurringRule={handleSaveRecurringRule}
          onRequestDelete={handleRequestDeleteTransaction}
          onRequestDeleteInstallmentGroup={handleRequestDeleteInstallmentGroup}
          toasts={toasts}
        />
      )}

      <Suspense fallback={<ViewSuspenseFallback />}>
        {activeView === 'goals' && (
          <GoalsReserveView
            state={state}
            ceiling={ceiling}
            periodTransactions={periodTransactions}
            referenceDate={referenceDate}
            onNavigate={handleNavigate}
            onAddReserveMovement={handleAddReserveMovement}
            onRequestDeleteReserveMovement={handleRequestDeleteReserveMovement}
            onCreateGoal={handleCreateGoal}
            onEditGoal={handleEditGoal}
            onContributeToGoal={handleContributeToGoal}
            onWithdrawFromGoal={handleWithdrawFromGoal}
            onTransferBetweenGoals={handleTransferBetweenGoals}
            onReconcileGoalReserve={handleReconcileGoalReserve}
            onRequestDeleteGoal={handleRequestDeleteGoal}
            onUpdateReserveTarget={handleUpdateReserveTarget}
            toasts={toasts}
          />
        )}

        {activeView === 'plans' && (
          <PlansView
            currentPlan={state.profile.plan}
            billingInfo={billingInfo}
            referenceDate={referenceDate}
            onNavigate={handleNavigate}
            onSelectPlan={handleSelectPlan}
            toasts={toasts}
          />
        )}

        {activeView === 'reports' && (
          <ReportsView
            state={state}
            ceiling={ceiling}
            periodLabel={periodLabel}
            periodTransactions={periodTransactions}
            referenceDate={referenceDate}
            onNavigate={handleNavigate}
            onNotifyToast={notifyToast}
            toasts={toasts}
          />
        )}

        {activeView === 'ai-chat' && (
          <AiChatView
            state={state}
            ceiling={ceiling}
            periodLabel={periodLabel}
            periodTransactions={periodTransactions}
            referenceDate={referenceDate}
            onNavigate={handleNavigate}
            onRegisterSuggestedExpense={(draft) => {
              setEditingTransaction(null);
              setQuickRecordDraft(draft);
              setActiveView('quick-record');
            }}
            onNotifyToast={notifyToast}
            toasts={toasts}
          />
        )}

        {activeView === 'profile' && (
          <ProfileView
            state={state}
            dbDialect={dbDialect}
            legacyMigrationCount={legacyCandidates.length}
            onOpenLegacyMigration={() => {
              void refreshLegacyCandidates(true);
            }}
            onNavigate={handleNavigate}
            onUpdateProfileInfo={handleUpdateProfileInfo}
            onUpdateBudgetField={handleUpdateBudgetField}
            onTogglePreference={handleTogglePreference}
            onAddCategory={handleAddCategory}
            onRemoveCategory={handleRemoveCategory}
            onExportBackup={handleExportBackup}
            onRestoreBackup={handleRestoreBackup}
            onRequestResetDemo={handleRequestResetDemo}
            onRequestResetEmpty={handleRequestResetEmpty}
            onRequestLogout={handleRequestLogout}
            recoveryReport={recoveryReport}
            onDownloadRawSnapshot={handleDownloadRawSnapshot}
            toasts={toasts}
          />
        )}

        {activeView === 'statement' && (
          <StatementView
            state={state}
            periodLabel={periodLabel}
            periodStart={periodStart}
            periodEnd={periodEnd}
            allExpandedTransactions={allExpandedTransactions}
            periodTransactions={periodTransactions}
            onNavigate={handleNavigate}
            onEditTransaction={(tx) => {
              setQuickRecordDraft(null);
              setEditingTransaction(tx);
              setActiveView('quick-record');
            }}
            onToggleTransactionStatus={handleToggleTransactionStatus}
            onRequestReverseTransaction={handleRequestReverseTransaction}
            onRequestDeleteTransaction={handleRequestDeleteTransaction}
            onToggleRecurringRule={handleToggleRecurringRule}
            onRequestDeleteRecurringRule={handleRequestDeleteRecurringRule}
            toasts={toasts}
          />
        )}
      </Suspense>

      {/* Modal: Migração segura de dados locais legados (localStorage -> servidor SQL) */}
      {legacyModalOpen && legacyCandidates.length > 0 && (
        <div
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="legacy-migration-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) setLegacyModalOpen(false);
          }}
        >
          <div className="w-full max-w-md max-h-[90vh] overflow-y-auto bg-dark-surface-variant border border-primary/50 rounded-xl p-5 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between border-b border-dark-outline pb-3">
              <div className="flex items-center gap-2">
                <span className="material-symbols-outlined text-primary text-xl">
                  cloud_upload
                </span>
                <h3
                  id="legacy-migration-title"
                  className="font-headline text-headline-sm text-dark-on-surface font-bold"
                >
                  Importar Dados Locais Antigos
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setLegacyModalOpen(false)}
                aria-label="Fechar migração de dados locais"
                className="w-8 h-8 rounded-full bg-dark-surface text-dark-on-surface-variant hover:text-dark-on-surface flex items-center justify-center"
              >
                <span className="material-symbols-outlined text-base">close</span>
              </button>
            </div>

            <p className="text-xs text-dark-on-surface-variant leading-relaxed">
              Encontramos lançamentos salvos anteriormente no armazenamento local deste navegador.
              Você pode importá-los agora para a sua conta autenticada no banco SQL sem apagar nada automaticamente.
            </p>

            {legacyPreviewState.error && (
              <div
                role="alert"
                className="p-2.5 rounded bg-error/10 border border-error/40 text-[11px] text-error"
              >
                {legacyPreviewState.error}
              </div>
            )}

            <div className="space-y-2.5">
              {legacyCandidates.map((cand) => {
                const preview = legacyPreviewState.previews.find(
                  (p) => p.sourceKey === cand.sourceKey
                );
                const busy = legacyPreviewState.importingKey === cand.sourceKey;
                return (
                  <div
                    key={cand.sourceKey}
                    className="p-3 rounded-DEFAULT bg-dark-surface border border-dark-outline space-y-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-xs font-bold text-dark-on-surface truncate">
                          {cand.accountName}
                        </p>
                        <p className="text-[10px] text-dark-on-surface-variant truncate">
                          {cand.accountEmail}
                        </p>
                      </div>
                      <span className="text-[10px] px-2 py-0.5 rounded bg-dark-surface-variant border border-dark-outline text-dark-on-surface-variant whitespace-nowrap tabular-nums">
                        {preview?.transactionsCount ?? cand.workspace.transactions.length} lanç. •{' '}
                        {preview?.goalsCount ?? cand.workspace.goals.length} metas
                      </span>
                    </div>

                    <div className="flex flex-wrap gap-2 pt-1">
                      {!legacyPreviewState.serverHasData ? (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleImportLegacyCandidate(cand, 'replace_if_empty')}
                          className="flex-1 py-2 px-3 rounded bg-primary text-on-primary text-[11px] font-bold hover:bg-accent disabled:opacity-60"
                        >
                          {busy ? 'Importando...' : 'Importar para esta conta'}
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            void handleImportLegacyCandidate(cand, 'overwrite_with_local')
                          }
                          className="flex-1 py-2 px-3 rounded bg-warning/20 border border-warning/40 text-warning text-[11px] font-bold hover:bg-warning/30 disabled:opacity-60"
                        >
                          {busy
                            ? 'Substituindo...'
                            : 'Substituir dados do servidor por estes dados locais'}
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          markLegacyLocalWorkspaceMigrated(cand.sourceKey);
                          const remaining = collectLegacyLocalWorkspacesForMigration();
                          setLegacyCandidates(remaining);
                          if (remaining.length === 0) setLegacyModalOpen(false);
                        }}
                        className="py-2 px-3 rounded bg-dark-surface-variant border border-dark-outline text-[11px] text-dark-on-surface-variant hover:text-dark-on-surface"
                      >
                        Ignorar
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={Boolean(pendingConfirm)}
        title={pendingConfirm?.title ?? ''}
        description={pendingConfirm?.description ?? ''}
        confirmLabel={pendingConfirm?.confirmLabel}
        tone={pendingConfirm?.tone}
        onCancel={() => setPendingConfirm(null)}
        onConfirm={() => {
          const act = pendingConfirm?.action;
          setPendingConfirm(null);
          void act?.();
        }}
      />
    </>
  );
}
