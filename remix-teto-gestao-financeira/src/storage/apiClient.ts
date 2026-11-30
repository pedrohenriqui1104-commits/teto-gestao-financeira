import type {
  AssistantAnalysis,
  BillingStatusInfo,
  PlanTier,
  PublicAccountSummary,
  WorkspaceState,
} from '../domain/types.ts';
import type { RecoveryReport } from './repository.ts';

// Token mantido apenas em memória (nunca gravado em localStorage/sessionStorage) como fallback
// quando cookies HttpOnly estiverem restritos em determinados contextos de iframe.
let inMemorySessionToken: string | null = null;

export function setInMemorySessionToken(token: string | null): void {
  inMemorySessionToken = token && token.trim() ? token.trim() : null;
}

export function clearInMemorySessionToken(): void {
  inMemorySessionToken = null;
}

function buildHeaders(extra?: Record<string, string>): HeadersInit {
  const headers: Record<string, string> = {
    'X-Requested-With': 'XMLHttpRequest',
    ...extra,
  };
  if (inMemorySessionToken) {
    headers.Authorization = `Bearer ${inMemorySessionToken}`;
  }
  return headers;
}

async function parseJsonSafe<T>(res: Response): Promise<T | null> {
  try {
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export interface AuthSessionResponse {
  user: PublicAccountSummary;
  workspace: WorkspaceState;
  billing: BillingStatusInfo;
  sessionToken?: string;
  dbDialect?: 'sqlite' | 'postgres';
}

export interface PasswordResetRequestResponse {
  ok: true;
  emailConfigured: boolean;
  deliveryMode: 'smtp-not-configured-preview' | 'smtp-not-configured-blocked' | 'smtp-queued';
  message: string;
  previewToken?: string;
  expiresInMinutes: number;
}

export interface LocalMigrationPreviewItem {
  index: number;
  sourceKey: string;
  accountName?: string;
  accountEmail?: string;
  valid: boolean;
  isDemoData?: boolean;
  transactionsCount?: number;
  recurringRulesCount?: number;
  reserveMovementsCount?: number;
  goalsCount?: number;
  hadPartialRecovery?: boolean;
  error?: string;
}

export interface AiStatusResponse {
  geminiConfigured: boolean;
  mode: 'gemini' | 'local-simulator';
  authMode: 'session-verified' | 'local-mvp-unauthenticated';
  contextTrust: 'server-verified' | 'client-reported-unverified';
  rateLimitScope: string;
  productionAuthEnforced: boolean;
  demoModeAllowed: boolean;
}

export async function fetchDemoAccountsFromServer(): Promise<{
  accounts: PublicAccountSummary[];
  dbDialect: 'sqlite' | 'postgres' | null;
}> {
  const res = await fetch('/api/auth/accounts', {
    credentials: 'include',
    headers: buildHeaders(),
  });
  if (!res.ok) {
    throw new Error('Falha ao consultar contas de demonstração no servidor.');
  }
  const data = await parseJsonSafe<{
    accounts?: PublicAccountSummary[];
    dbDialect?: 'sqlite' | 'postgres';
  }>(res);
  return {
    accounts: Array.isArray(data?.accounts) ? data.accounts : [],
    dbDialect: data?.dbDialect ?? null,
  };
}

export async function fetchCurrentSessionFromServer(): Promise<AuthSessionResponse | null> {
  const res = await fetch('/api/auth/me', {
    credentials: 'include',
    headers: buildHeaders(),
  });
  if (res.status === 401) {
    return null;
  }
  if (!res.ok) {
    throw new Error('Não foi possível restaurar a sessão no servidor.');
  }
  const data = await parseJsonSafe<AuthSessionResponse>(res);
  return data;
}

export async function loginWithServer(
  email: string,
  password: string,
  rememberMe: boolean
): Promise<{ ok: true; data: AuthSessionResponse } | { ok: false; error: string }> {
  const res = await fetch('/api/auth/login', {
    method: 'POST',
    credentials: 'include',
    headers: buildHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ email, password, rememberMe }),
  });
  const data = await parseJsonSafe<AuthSessionResponse & { error?: string }>(res);
  if (!res.ok || !data?.user || !data?.workspace) {
    return { ok: false, error: data?.error ?? 'E-mail ou senha inválidos.' };
  }
  if (data.sessionToken) setInMemorySessionToken(data.sessionToken);
  return { ok: true, data };
}

export async function loginDemoWithServer(
  accountId: string,
  rememberMe: boolean
): Promise<{ ok: true; data: AuthSessionResponse } | { ok: false; error: string }> {
  const res = await fetch('/api/auth/demo', {
    method: 'POST',
    credentials: 'include',
    headers: buildHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ accountId, rememberMe }),
  });
  const data = await parseJsonSafe<AuthSessionResponse & { error?: string }>(res);
  if (!res.ok || !data?.user || !data?.workspace) {
    return { ok: false, error: data?.error ?? 'Não foi possível iniciar sessão demo.' };
  }
  if (data.sessionToken) setInMemorySessionToken(data.sessionToken);
  return { ok: true, data };
}

export async function registerWithServer(input: {
  name: string;
  email: string;
  password: string;
}): Promise<{ ok: true; data: AuthSessionResponse } | { ok: false; error: string }> {
  const res = await fetch('/api/auth/register', {
    method: 'POST',
    credentials: 'include',
    headers: buildHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ ...input, rememberMe: true }),
  });
  const data = await parseJsonSafe<AuthSessionResponse & { error?: string }>(res);
  if (!res.ok || !data?.user || !data?.workspace) {
    return { ok: false, error: data?.error ?? 'Não foi possível criar a conta.' };
  }
  if (data.sessionToken) setInMemorySessionToken(data.sessionToken);
  return { ok: true, data };
}

export async function logoutFromServer(): Promise<void> {
  try {
    await fetch('/api/auth/logout', {
      method: 'POST',
      credentials: 'include',
      headers: buildHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({}),
    });
  } finally {
    clearInMemorySessionToken();
  }
}

export async function requestPasswordResetFromServer(
  email: string
): Promise<{ ok: true; data: PasswordResetRequestResponse } | { ok: false; error: string }> {
  const res = await fetch('/api/auth/forgot-password', {
    method: 'POST',
    credentials: 'include',
    headers: buildHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ email }),
  });
  const data = await parseJsonSafe<PasswordResetRequestResponse & { error?: string }>(res);
  if (!res.ok || !data) {
    return { ok: false, error: data?.error ?? 'Erro ao solicitar recuperação.' };
  }
  return { ok: true, data };
}

export async function resetPasswordOnServer(
  token: string,
  newPassword: string
): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  const res = await fetch('/api/auth/reset-password', {
    method: 'POST',
    credentials: 'include',
    headers: buildHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ token, newPassword }),
  });
  const data = await parseJsonSafe<{ ok?: boolean; message?: string; error?: string }>(res);
  if (!res.ok || !data?.ok) {
    return { ok: false, error: data?.error ?? 'Não foi possível redefinir a senha.' };
  }
  return { ok: true, message: data.message ?? 'Senha atualizada com sucesso.' };
}

export async function saveWorkspaceToServer(
  workspace: WorkspaceState
): Promise<
  | { ok: true; workspace: WorkspaceState; recoveryReport?: RecoveryReport }
  | { ok: false; error: string }
> {
  const res = await fetch('/api/workspace', {
    method: 'PUT',
    credentials: 'include',
    headers: buildHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ workspace }),
  });
  const data = await parseJsonSafe<{
    ok?: boolean;
    workspace?: WorkspaceState;
    recoveryReport?: RecoveryReport;
    error?: string;
  }>(res);
  if (!res.ok || !data?.workspace) {
    return { ok: false, error: data?.error ?? 'Falha ao salvar alterações no servidor.' };
  }
  return { ok: true, workspace: data.workspace, recoveryReport: data.recoveryReport };
}

export async function previewLocalMigrationOnServer(
  items: Array<{
    sourceKey: string;
    accountName: string;
    accountEmail: string;
    workspace: WorkspaceState;
  }>
): Promise<
  | { ok: true; serverHasData: boolean; previews: LocalMigrationPreviewItem[] }
  | { ok: false; error: string }
> {
  const res = await fetch('/api/workspace/migrate-local/preview', {
    method: 'POST',
    credentials: 'include',
    headers: buildHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ items }),
  });
  const data = await parseJsonSafe<{
    serverHasData?: boolean;
    previews?: LocalMigrationPreviewItem[];
    error?: string;
  }>(res);
  if (!res.ok || !Array.isArray(data?.previews)) {
    return { ok: false, error: data?.error ?? 'Falha ao analisar dados locais.' };
  }
  return {
    ok: true,
    serverHasData: Boolean(data.serverHasData),
    previews: data.previews,
  };
}

export async function importLocalMigrationToServer(
  workspace: WorkspaceState,
  mode: 'replace_if_empty' | 'overwrite_with_local'
): Promise<
  | { ok: true; workspace: WorkspaceState; report?: RecoveryReport }
  | { ok: false; error: string; requiresOverwriteConfirmation?: boolean }
> {
  const res = await fetch('/api/workspace/migrate-local/import', {
    method: 'POST',
    credentials: 'include',
    headers: buildHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ workspace, mode }),
  });
  const data = await parseJsonSafe<{
    ok?: boolean;
    workspace?: WorkspaceState;
    report?: RecoveryReport;
    error?: string;
    requiresOverwriteConfirmation?: boolean;
  }>(res);
  if (!res.ok || !data?.workspace) {
    return {
      ok: false,
      error: data?.error ?? 'Falha ao importar dados locais para o servidor.',
      requiresOverwriteConfirmation: data?.requiresOverwriteConfirmation,
    };
  }
  return { ok: true, workspace: data.workspace, report: data.report };
}

export async function updatePlanOnServer(
  plan: PlanTier,
  paymentMethod?: 'pix' | 'cartao'
): Promise<
  | { ok: true; billing: BillingStatusInfo; workspace: WorkspaceState | null }
  | { ok: false; error: string }
> {
  const res = await fetch('/api/billing/checkout-session', {
    method: 'POST',
    credentials: 'include',
    headers: buildHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ plan, paymentMethod }),
  });
  const data = await parseJsonSafe<{
    ok?: boolean;
    billing?: BillingStatusInfo;
    workspace?: WorkspaceState | null;
    error?: string;
  }>(res);
  if (!res.ok || !data?.billing) {
    return { ok: false, error: data?.error ?? 'Não foi possível atualizar o plano.' };
  }
  return { ok: true, billing: data.billing, workspace: data.workspace ?? null };
}

export async function fetchAiStatusFromServer(): Promise<AiStatusResponse | null> {
  try {
    const res = await fetch('/api/ai/status', {
      credentials: 'include',
      headers: buildHeaders(),
    });
    if (!res.ok) return null;
    return await parseJsonSafe<AiStatusResponse>(res);
  } catch {
    return null;
  }
}

export async function askAiAssistantOnServer(
  body: {
    prompt: string;
    history: Array<{ sender: 'user' | 'ai'; text: string }>;
    financialContext: Record<string, unknown>;
  },
  signal?: AbortSignal
): Promise<{
  status: number;
  ok: boolean;
  payload: {
    error?: string;
    geminiConfigured?: boolean;
    authRequiredInProduction?: boolean;
    contextTrust?: 'server-verified' | 'client-reported-unverified';
    analysis?: AssistantAnalysis;
  } | null;
}> {
  const res = await fetch('/api/ai/assistant', {
    method: 'POST',
    credentials: 'include',
    headers: buildHeaders({ 'Content-Type': 'application/json' }),
    signal,
    body: JSON.stringify(body),
  });
  const payload = await parseJsonSafe<{
    error?: string;
    geminiConfigured?: boolean;
    authRequiredInProduction?: boolean;
    contextTrust?: 'server-verified' | 'client-reported-unverified';
    analysis?: AssistantAnalysis;
  }>(res);
  return {
    status: res.status,
    ok: res.ok,
    payload,
  };
}
