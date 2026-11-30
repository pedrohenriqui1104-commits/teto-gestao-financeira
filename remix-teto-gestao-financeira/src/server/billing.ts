import { createHmac, timingSafeEqual } from 'node:crypto';
import type { BillingStatusInfo, PlanTier } from '../domain/types.ts';
import type { DatabaseClient, DbBillingRow, DbUserRow } from './db.ts';

export interface BillingCheckoutInput {
  plan: PlanTier;
  paymentMethod?: 'pix' | 'cartao';
}

export interface BillingGateway {
  readonly name: string;
  isConfigured(): boolean;
  getStatus(db: DatabaseClient, user: DbUserRow): Promise<BillingStatusInfo>;
  requestCheckoutOrSwitch(
    db: DatabaseClient,
    user: DbUserRow,
    input: BillingCheckoutInput
  ): Promise<{ billing: BillingStatusInfo; appliedPlan: PlanTier }>;
  processWebhook(
    db: DatabaseClient,
    rawBody: string,
    signatureHeader: string | undefined
  ): Promise<{ ok: true; updatedUserId: string; status: BillingStatusInfo } | { ok: false; statusCode: number; error: string }>;
}

function toBillingStatusInfo(
  row: DbBillingRow | null,
  fallbackPlan: PlanTier,
  gatewayConfigured: boolean
): BillingStatusInfo {
  const plan = row?.plan ?? fallbackPlan;
  const status = row?.status ?? (plan === 'premium' ? 'preview_demo' : 'free');

  let honestNotice =
    'Plano Gratuito ativo com todas as funções essenciais de Teto Diário, extrato e metas.';
  if (status === 'active_paid') {
    honestNotice = 'Assinatura Premium confirmada via webhook do gateway de pagamento.';
  } else if (status === 'pending_checkout') {
    honestNotice =
      'Checkout aguardando confirmação do gateway de pagamento antes de liberar cobrança ativa.';
  } else if (status === 'preview_demo' || plan === 'premium') {
    honestNotice = gatewayConfigured
      ? 'Modo de avaliação local do Premium ativo (sem cobrança confirmada pelo webhook).'
      : 'Modo demonstrativo do Plano Premium ativo (gateway de pagamento real não configurado; nenhuma cobrança é feita).';
  }

  return {
    plan,
    status,
    gateway: row?.gateway ?? (gatewayConfigured ? 'webhook-hmac' : 'local-preview'),
    paymentMethod: row?.paymentMethod ?? null,
    gatewayConfigured,
    trialEndsAt: row?.trialEndsAt ?? null,
    honestNotice,
  };
}

export class LocalPreviewBillingGateway implements BillingGateway {
  readonly name = 'local-preview';

  isConfigured(): boolean {
    return Boolean(process.env.PAYMENT_WEBHOOK_SECRET?.trim());
  }

  async getStatus(db: DatabaseClient, user: DbUserRow): Promise<BillingStatusInfo> {
    const row = await db.getBillingSubscription(user.id);
    const ws = await db.getWorkspaceByUserId(user.id);
    const wsPlan: PlanTier = ws?.state.profile.plan === 'premium' ? 'premium' : 'free';
    return toBillingStatusInfo(row, wsPlan, this.isConfigured());
  }

  async requestCheckoutOrSwitch(
    db: DatabaseClient,
    user: DbUserRow,
    input: BillingCheckoutInput
  ): Promise<{ billing: BillingStatusInfo; appliedPlan: PlanTier }> {
    const gatewayConfigured = this.isConfigured();

    if (input.plan === 'free') {
      const saved = await db.upsertBillingSubscription({
        userId: user.id,
        plan: 'free',
        status: 'free',
        gateway: gatewayConfigured ? 'webhook-hmac' : 'local-preview',
        paymentMethod: null,
        trialEndsAt: null,
        externalId: null,
      });

      const ws = await db.getWorkspaceByUserId(user.id);
      if (ws) {
        const nextState = {
          ...ws.state,
          profile: { ...ws.state.profile, plan: 'free' as const },
        };
        await db.upsertWorkspace(user.id, nextState);
      }

      await db.recordAuditEvent({
        userId: user.id,
        eventType: 'billing.plan_changed',
        metadata: { plan: 'free', status: 'free' },
      });

      return {
        billing: toBillingStatusInfo(saved, 'free', gatewayConfigured),
        appliedPlan: 'free',
      };
    }

    const trialEndsAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    if (gatewayConfigured) {
      const saved = await db.upsertBillingSubscription({
        userId: user.id,
        plan: 'free',
        status: 'pending_checkout',
        gateway: 'webhook-hmac',
        paymentMethod: input.paymentMethod ?? 'pix',
        trialEndsAt,
        externalId: `chk_${Date.now()}`,
      });
      await db.recordAuditEvent({
        userId: user.id,
        eventType: 'billing.checkout_initiated',
        metadata: { paymentMethod: input.paymentMethod ?? 'pix', status: 'pending_checkout' },
      });
      return {
        billing: toBillingStatusInfo(saved, 'free', true),
        appliedPlan: 'free',
      };
    }

    // Gateway real ausente -> ativa explicitamente apenas como preview_demo (sem fingir cobrança real)
    const saved = await db.upsertBillingSubscription({
      userId: user.id,
      plan: 'premium',
      status: 'preview_demo',
      gateway: 'local-preview',
      paymentMethod: input.paymentMethod ?? 'pix',
      trialEndsAt,
      externalId: null,
    });

    const ws = await db.getWorkspaceByUserId(user.id);
    if (ws) {
      const nextState = {
        ...ws.state,
        profile: { ...ws.state.profile, plan: 'premium' as const },
      };
      await db.upsertWorkspace(user.id, nextState);
    }

    await db.recordAuditEvent({
      userId: user.id,
      eventType: 'billing.preview_activated',
      metadata: { paymentMethod: input.paymentMethod ?? 'pix', status: 'preview_demo' },
    });

    return {
      billing: toBillingStatusInfo(saved, 'premium', false),
      appliedPlan: 'premium',
    };
  }

  async processWebhook(
    db: DatabaseClient,
    rawBody: string,
    signatureHeader: string | undefined
  ): Promise<
    | { ok: true; updatedUserId: string; status: BillingStatusInfo }
    | { ok: false; statusCode: number; error: string }
  > {
    const secret = process.env.PAYMENT_WEBHOOK_SECRET?.trim();
    if (!secret) {
      return {
        ok: false,
        statusCode: 501,
        error: 'Webhook de pagamento não configurado neste servidor (PAYMENT_WEBHOOK_SECRET ausente).',
      };
    }

    if (!signatureHeader || !signatureHeader.trim()) {
      return { ok: false, statusCode: 401, error: 'Assinatura do webhook ausente.' };
    }

    const expectedSig = createHmac('sha256', secret).update(rawBody).digest('hex');
    const providedClean = signatureHeader.replace(/^sha256=/i, '').trim();
    const expectedBuf = Buffer.from(expectedSig, 'hex');
    const providedBuf = Buffer.from(providedClean, 'hex');

    if (expectedBuf.length !== providedBuf.length || !timingSafeEqual(expectedBuf, providedBuf)) {
      return { ok: false, statusCode: 401, error: 'Assinatura do webhook inválida.' };
    }

    let payload: {
      userId?: unknown;
      status?: unknown;
      plan?: unknown;
      paymentMethod?: unknown;
      externalId?: unknown;
    };
    try {
      payload = JSON.parse(rawBody) as typeof payload;
    } catch {
      return { ok: false, statusCode: 400, error: 'Payload JSON inválido no webhook.' };
    }

    if (typeof payload.userId !== 'string' || !payload.userId.trim()) {
      return { ok: false, statusCode: 400, error: 'userId obrigatório no webhook.' };
    }

    const user = await db.findUserById(payload.userId);
    if (!user) {
      return { ok: false, statusCode: 404, error: 'Usuário do webhook não encontrado.' };
    }

    const nextPlan: PlanTier = payload.plan === 'premium' ? 'premium' : 'free';
    const nextStatus: DbBillingRow['status'] =
      payload.status === 'active_paid' && nextPlan === 'premium'
        ? 'active_paid'
        : nextPlan === 'free'
        ? 'free'
        : 'pending_checkout';

    const saved = await db.upsertBillingSubscription({
      userId: user.id,
      plan: nextPlan,
      status: nextStatus,
      gateway: 'webhook-hmac',
      paymentMethod:
        payload.paymentMethod === 'pix' || payload.paymentMethod === 'cartao'
          ? payload.paymentMethod
          : null,
      trialEndsAt: null,
      externalId: typeof payload.externalId === 'string' ? payload.externalId : null,
    });

    const ws = await db.getWorkspaceByUserId(user.id);
    if (ws) {
      await db.upsertWorkspace(user.id, {
        ...ws.state,
        profile: { ...ws.state.profile, plan: nextPlan },
      });
    }

    await db.recordAuditEvent({
      userId: user.id,
      eventType: 'billing.webhook_processed',
      metadata: { plan: nextPlan, status: nextStatus },
    });

    return {
      ok: true,
      updatedUserId: user.id,
      status: toBillingStatusInfo(saved, nextPlan, true),
    };
  }
}
