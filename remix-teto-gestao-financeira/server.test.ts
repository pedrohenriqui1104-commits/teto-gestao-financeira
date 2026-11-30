import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  createApp,
  InMemoryRateLimitStore,
  MAX_ABS_CENTS,
  type CreateAppOptions,
} from './server.ts';

async function withServer<T>(
  options: CreateAppOptions,
  fn: (baseUrl: string) => Promise<T>
): Promise<T> {
  const app = await createApp({ enableVite: false, ...options });
  const server = await new Promise<http.Server>((resolve) => {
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

function makeContext(overrides: Record<string, unknown> = {}) {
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
    ...overrides,
  };
}

function makeOkGeminiFactory(
  payload: Record<string, unknown> = {
    replyText: 'Resposta de teste.',
    simulationKind: 'nenhum',
    simulationAmountCents: 0,
  },
  onCall?: (params: { model: string; contents: string; config?: Record<string, unknown> }) => void
) {
  return () => ({
    models: {
      async generateContent(params: {
        model: string;
        contents: string;
        config?: Record<string, unknown>;
      }) {
        onCall?.(params);
        return { text: JSON.stringify(payload) };
      },
    },
  });
}

// ============================================================================
// 1. AUTENTICAÇÃO E GUARDA DE PRODUÇÃO
// ============================================================================

test('API Express / Autenticação: bloqueia sem sessão, rejeita sessão inválida, aceita válida, bloqueia produção sem auth e libera demo explícito', async () => {
  const ctx = makeContext();

  // Sem sessão / sessão inválida / sessão válida
  await withServer(
    {
      apiKeyOverride: 'key-auth-test',
      rateLimiter: new InMemoryRateLimitStore({ maxRequests: 50, windowMs: 60_000 }),
      authenticateRequest: (req) => {
        if (req.headers.authorization === 'Bearer valid-session') {
          return {
            id: 'u-1',
            email: 'lucas@teto.app',
            role: 'user',
            authProvider: 'jwt-bearer',
          };
        }
        return null;
      },
      geminiClientFactory: makeOkGeminiFactory(),
    },
    async (baseUrl) => {
      const noSession = await fetch(`${baseUrl}/api/ai/assistant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Qual meu teto?', financialContext: ctx }),
      });
      assert.equal(noSession.status, 401);

      const invalidSession = await fetch(`${baseUrl}/api/ai/assistant`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer invalid-token',
        },
        body: JSON.stringify({ prompt: 'Qual meu teto?', financialContext: ctx }),
      });
      assert.equal(invalidSession.status, 401);

      const validSession = await fetch(`${baseUrl}/api/ai/assistant`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer valid-session',
        },
        body: JSON.stringify({ prompt: 'Qual meu teto?', financialContext: ctx }),
      });
      assert.equal(validSession.status, 200);
    }
  );

  // Falha no verificador de sessão também retorna 401
  await withServer(
    {
      apiKeyOverride: 'key-auth-throw',
      authenticateRequest: () => {
        throw new Error('session store unavailable');
      },
      geminiClientFactory: makeOkGeminiFactory(),
    },
    async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/ai/assistant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Qual meu teto?', financialContext: ctx }),
      });
      assert.equal(res.status, 401);
    }
  );

  // Produção sem auth e sem demo explícito -> 403 e /api/ai/status honesto
  await withServer(
    {
      apiKeyOverride: 'key-prod',
      isProductionMode: true,
      allowUnauthenticatedDemoInProduction: false,
      geminiClientFactory: makeOkGeminiFactory(),
    },
    async (baseUrl) => {
      const statusRes = await fetch(`${baseUrl}/api/ai/status`);
      const status = (await statusRes.json()) as Record<string, unknown>;
      assert.equal(status.productionAuthEnforced, true);
      assert.equal(status.demoModeAllowed, false);
      assert.equal(status.mode, 'local-simulator');
      assert.equal(status.contextTrust, 'client-reported-unverified');

      const blocked = await fetch(`${baseUrl}/api/ai/assistant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Qual meu teto?', financialContext: ctx }),
      });
      assert.equal(blocked.status, 403);
      const json = (await blocked.json()) as Record<string, unknown>;
      assert.equal(json.authRequiredInProduction, true);
    }
  );

  // Produção com modo demo explícito -> 200
  await withServer(
    {
      apiKeyOverride: 'key-prod-demo',
      isProductionMode: true,
      allowUnauthenticatedDemoInProduction: true,
      geminiClientFactory: makeOkGeminiFactory(),
    },
    async (baseUrl) => {
      const statusRes = await fetch(`${baseUrl}/api/ai/status`);
      const status = (await statusRes.json()) as Record<string, unknown>;
      assert.equal(status.demoModeAllowed, true);
      assert.equal(status.mode, 'gemini');

      const ok = await fetch(`${baseUrl}/api/ai/assistant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Qual meu teto?', financialContext: ctx }),
      });
      assert.equal(ok.status, 200);
    }
  );
});

// ============================================================================
// 2. GEMINI: CHAVE AUSENTE, MODELOS, FALLBACK, TIMEOUT, ERROS E DESCRIÇÃO HONESTA
// ============================================================================

test('API Express / Gemini: trata chave ausente, modelos válidos, fallback único, resposta vazia, JSON inválido, timeout e descrição honesta de contexto', async () => {
  const ctx = makeContext();

  // Chave ausente -> 503
  await withServer(
    {
      apiKeyOverride: null,
      rateLimiter: new InMemoryRateLimitStore({ maxRequests: 50, windowMs: 60_000 }),
    },
    async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/ai/assistant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Qual meu teto?', financialContext: ctx }),
      });
      assert.equal(res.status, 503);
      const json = (await res.json()) as Record<string, unknown>;
      assert.equal(json.geminiConfigured, false);
    }
  );

  // Verifica texto enviado ao Gemini: NÃO pode chamar o contexto de "real" ou "confirmado bancário"
  let capturedContents = '';
  let capturedSystemInstruction = '';
  await withServer(
    {
      apiKeyOverride: 'key-honesty',
      rateLimiter: new InMemoryRateLimitStore({ maxRequests: 50, windowMs: 60_000 }),
      geminiClientFactory: makeOkGeminiFactory(undefined, (params) => {
        capturedContents = params.contents;
        capturedSystemInstruction = String(params.config?.systemInstruction ?? '');
      }),
    },
    async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/ai/assistant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Qual meu saldo?', financialContext: ctx }),
      });
      assert.equal(res.status, 200);
      assert.equal(capturedContents.includes('Contexto financeiro real'), false);
      assert.equal(capturedContents.includes('dados bancários confirmados'), false);
      assert.match(capturedContents, /client-reported-unverified/);
      assert.match(capturedContents, /informado pelo cliente/i);
      assert.match(capturedSystemInstruction, /insuficiente/i);
    }
  );

  // Modelo indisponível em todos os candidatos (404 / 503) -> exatamente 2 tentativas e 502
  const attemptedAllFail: string[] = [];
  await withServer(
    {
      apiKeyOverride: 'key-unavailable',
      rateLimiter: new InMemoryRateLimitStore({ maxRequests: 50, windowMs: 60_000 }),
      geminiClientFactory: () => ({
        models: {
          async generateContent({ model }) {
            attemptedAllFail.push(model);
            throw new Error(model === 'gemini-4-hydrogen' ? '404 NOT_FOUND' : '503 UNAVAILABLE');
          },
        },
      }),
    },
    async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/ai/assistant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Qual meu teto?', financialContext: ctx }),
      });
      assert.equal(res.status, 502);
      assert.deepEqual(attemptedAllFail, ['gemini-4-hydrogen', 'gemini-3.1-flash-lite']);
    }
  );

  // Fallback bem-sucedido quando primário dá 429/500 e secundário responde
  const attemptedFallbackOk: string[] = [];
  await withServer(
    {
      apiKeyOverride: 'key-fallback-ok',
      rateLimiter: new InMemoryRateLimitStore({ maxRequests: 50, windowMs: 60_000 }),
      geminiClientFactory: () => ({
        models: {
          async generateContent({ model }) {
            attemptedFallbackOk.push(model);
            if (model === 'gemini-4-hydrogen') {
              throw new Error('429 RESOURCE_EXHAUSTED');
            }
            return {
              text: JSON.stringify({
                replyText: 'Resposta do fallback.',
                simulationKind: 'nenhum',
                simulationAmountCents: 0,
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
        body: JSON.stringify({ prompt: 'Qual meu teto?', financialContext: ctx }),
      });
      assert.equal(res.status, 200);
      assert.deepEqual(attemptedFallbackOk, ['gemini-4-hydrogen', 'gemini-3.1-flash-lite']);
    }
  );

  // Erro 401/API_KEY_INVALID aborta imediatamente (1 tentativa) sem expor chave
  const authAttempts: string[] = [];
  await withServer(
    {
      apiKeyOverride: 'super-secret-api-key-999',
      rateLimiter: new InMemoryRateLimitStore({ maxRequests: 50, windowMs: 60_000 }),
      geminiClientFactory: () => ({
        models: {
          async generateContent({ model }) {
            authAttempts.push(model);
            throw new Error('401 API_KEY_INVALID key=super-secret-api-key-999');
          },
        },
      }),
    },
    async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/ai/assistant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Qual meu teto?', financialContext: ctx }),
      });
      assert.equal(res.status, 502);
      assert.deepEqual(authAttempts, ['gemini-4-hydrogen']);
      const bodyText = await res.text();
      assert.equal(bodyText.includes('super-secret-api-key-999'), false);
    }
  );

  // Resposta vazia retornada pelo modelo -> 502
  await withServer(
    {
      apiKeyOverride: 'key-empty-resp',
      geminiClientFactory: () => ({
        models: {
          async generateContent() {
            return { text: '   ' };
          },
        },
      }),
    },
    async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/ai/assistant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Qual meu teto?', financialContext: ctx }),
      });
      assert.equal(res.status, 502);
    }
  );

  // JSON inválido retornado pelo modelo -> 502
  await withServer(
    {
      apiKeyOverride: 'key-bad-json',
      geminiClientFactory: () => ({
        models: {
          async generateContent() {
            return { text: 'texto não json {' };
          },
        },
      }),
    },
    async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/ai/assistant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Qual meu teto?', financialContext: ctx }),
      });
      assert.equal(res.status, 502);
    }
  );

  // Timeout imposto via requestTimeoutMs -> dispara 502 sem travar (max 2 tentativas)
  const timeoutAttempts: string[] = [];
  await withServer(
    {
      apiKeyOverride: 'key-timeout',
      requestTimeoutMs: 40,
      geminiClientFactory: () => ({
        models: {
          async generateContent({ model }) {
            timeoutAttempts.push(model);
            return await new Promise<{ text?: string }>(() => {
              // Nunca resolve para exercitar timeout real do servidor
            });
          },
        },
      }),
    },
    async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/ai/assistant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Qual meu teto?', financialContext: ctx }),
      });
      assert.equal(res.status, 502);
      assert.deepEqual(timeoutAttempts, ['gemini-4-hydrogen', 'gemini-3.1-flash-lite']);
      const json = (await res.json()) as Record<string, unknown>;
      assert.match(String(json.error), /limite|demorou/i);
    }
  );
});

// ============================================================================
// 3. SEGURANÇA DE PAYLOAD E RATE LIMITING
// ============================================================================

test('API Express / Segurança e Rate Limit: valida payloads, headers, IP inválido, proxy confiável e reinício do store', async () => {
  const ctx = makeContext();

  await withServer(
    {
      apiKeyOverride: 'key-sec',
      rateLimiter: new InMemoryRateLimitStore({ maxRequests: 50, windowMs: 60_000 }),
      geminiClientFactory: makeOkGeminiFactory(),
    },
    async (baseUrl) => {
      const postRaw = async (rawBody: string) =>
        fetch(`${baseUrl}/api/ai/assistant`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: rawBody,
        });

      // Payload inválido (JSON quebrado e payload não-objeto)
      assert.equal((await postRaw('{quebrado')).status, 400);
      assert.equal((await postRaw('["array"]')).status, 400);

      // Campos inesperados no body e em financialContext
      assert.equal(
        (await postRaw(JSON.stringify({ prompt: 'Oi', financialContext: ctx, extra: 1 }))).status,
        400
      );
      assert.equal(
        (
          await postRaw(
            JSON.stringify({
              prompt: 'Oi',
              financialContext: { ...ctx, hackerField: true },
            })
          )
        ).status,
        400
      );

      // Prompt vazio e > 600 chars
      assert.equal(
        (await postRaw(JSON.stringify({ prompt: '   ', financialContext: ctx }))).status,
        400
      );
      assert.equal(
        (await postRaw(JSON.stringify({ prompt: 'a'.repeat(601), financialContext: ctx }))).status,
        400
      );

      // Histórico > 20 itens
      const overHistory = Array.from({ length: 21 }, (_, idx) => ({
        sender: idx % 2 === 0 ? 'user' : 'ai',
        text: `msg ${idx}`,
      }));
      assert.equal(
        (
          await postRaw(
            JSON.stringify({
              prompt: 'Qual meu teto?',
              financialContext: ctx,
              history: overHistory,
            })
          )
        ).status,
        400
      );

      // financialContext inválido (limites, inteiros, data calendário)
      assert.equal(
        (
          await postRaw(
            JSON.stringify({
              prompt: 'Qual meu teto?',
              financialContext: { ...ctx, availableToSpendCents: MAX_ABS_CENTS + 1 },
            })
          )
        ).status,
        400
      );
      assert.equal(
        (
          await postRaw(
            JSON.stringify({
              prompt: 'Qual meu teto?',
              financialContext: { ...ctx, dailyCeilingCents: 100.5 },
            })
          )
        ).status,
        400
      );
      assert.equal(
        (
          await postRaw(
            JSON.stringify({
              prompt: 'Qual meu teto?',
              financialContext: { ...ctx, referenceDate: '2026-02-30' },
            })
          )
        ).status,
        400
      );
    }
  );

  // trustProxy = true com IP inválido em X-Forwarded-For deve cair em fallback seguro (socket IP), não aceitar string arbitrária
  const proxyStore = new InMemoryRateLimitStore({ maxRequests: 2, windowMs: 60_000 });
  await withServer(
    {
      apiKeyOverride: 'key-proxy',
      trustProxy: true,
      rateLimiter: proxyStore,
      geminiClientFactory: makeOkGeminiFactory(),
    },
    async (baseUrl) => {
      const r1 = await fetch(`${baseUrl}/api/ai/assistant`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': 'not-an-ip-spoof-1',
        },
        body: JSON.stringify({ prompt: 'Qual meu teto?', financialContext: ctx }),
      });
      assert.equal(r1.status, 200);

      const r2 = await fetch(`${baseUrl}/api/ai/assistant`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': 'not-an-ip-spoof-2',
        },
        body: JSON.stringify({ prompt: 'Qual meu teto?', financialContext: ctx }),
      });
      assert.equal(r2.status, 200);

      // Como ambos os XFF inválidos caíram para o mesmo IP do socket (127.0.0.1), o 3º excede o limite -> 429 + Retry-After
      const r3 = await fetch(`${baseUrl}/api/ai/assistant`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': 'not-an-ip-spoof-3',
        },
        body: JSON.stringify({ prompt: 'Qual meu teto?', financialContext: ctx }),
      });
      assert.equal(r3.status, 429);
      assert.ok(Number(r3.headers.get('retry-after')) >= 1);
    }
  );

  // Reinício com novo store reseta o contador (documentado como limitação em memória)
  await withServer(
    {
      apiKeyOverride: 'key-restart',
      rateLimiter: new InMemoryRateLimitStore({ maxRequests: 2, windowMs: 60_000 }),
      geminiClientFactory: makeOkGeminiFactory(),
    },
    async (baseUrl) => {
      const resAfterRestart = await fetch(`${baseUrl}/api/ai/assistant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Qual meu teto?', financialContext: ctx }),
      });
      assert.equal(resAfterRestart.status, 200);
    }
  );

  // Limpeza de entradas expiradas e ausência de chave/IP usando fallback 'unknown-client'
  const unitStore = new InMemoryRateLimitStore({ windowMs: 1000, maxRequests: 2, maxEntries: 10 });
  const u1 = unitStore.consume('', 1000);
  const u2 = unitStore.consume('', 1100);
  const u3 = unitStore.consume('', 1200);
  assert.equal(u1.allowed, true);
  assert.equal(u2.allowed, true);
  assert.equal(u3.allowed, false);
  assert.ok(u3.resetAfterSeconds >= 1);
  // Após expirar a janela (> 1000ms), consome novamente e limpa expirados
  const uExpired = unitStore.consume('', 5000);
  assert.equal(uExpired.allowed, true);
  assert.equal(unitStore.size, 1);
});

// ============================================================================
// 4. VALIDAÇÃO FINANCEIRA DAS SIMULAÇÕES DO GEMINI
// ============================================================================

test('API Express / Validação Financeira: garante correspondência exata, rejeita divergência, ambiguidade, ausência de valor, tipo incorreto e fora dos limites', async () => {
  const ctx = makeContext();
  let nextMock: Record<string, unknown> = {
    replyText: 'Ok',
    simulationKind: 'nenhum',
    simulationAmountCents: 0,
  };

  await withServer(
    {
      apiKeyOverride: 'key-fin-val',
      rateLimiter: new InMemoryRateLimitStore({ maxRequests: 100, windowMs: 60_000 }),
      geminiClientFactory: () => ({
        models: {
          async generateContent() {
            return { text: JSON.stringify(nextMock) };
          },
        },
      }),
    },
    async (baseUrl) => {
      const post = async (prompt: string) => {
        const res = await fetch(`${baseUrl}/api/ai/assistant`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt, financialContext: ctx }),
        });
        return { status: res.status, json: (await res.json()) as Record<string, any> };
      };

      // Correspondência exata
      nextMock = {
        replyText: 'Compra de R$ 125,50 cabe no teto.',
        simulationKind: 'despesa',
        simulationAmountCents: 12550,
        suggestedDescription: 'Tênis',
        suggestedCategoryId: 'cat-ali',
      };
      const exact = await post('Posso comprar algo de R$ 125,50?');
      assert.equal(exact.status, 200);
      assert.equal(exact.json.simulationRejected, undefined);
      assert.equal(exact.json.analysis.amountCents, 12550);

      // Divergência de valor (modelo retorna 15000 para pergunta de 10000)
      nextMock = {
        replyText: 'Simulando R$ 150,00.',
        simulationKind: 'despesa',
        simulationAmountCents: 15000,
      };
      const mismatch = await post('Posso gastar R$ 100?');
      assert.equal(mismatch.json.simulationRejected, true);
      assert.equal(mismatch.json.analysis.amountCents, undefined);

      // Pergunta ambígua ("ou")
      nextMock = {
        replyText: 'Escolhi R$ 80,00.',
        simulationKind: 'despesa',
        simulationAmountCents: 8000,
      };
      const ambiguous = await post('Gasto R$ 80 ou R$ 120?');
      assert.equal(ambiguous.json.simulationRejected, true);
      assert.equal(ambiguous.json.analysis.amountCents, undefined);

      // Pergunta sem valor monetário explícito
      nextMock = {
        replyText: 'Estimei R$ 70,00.',
        simulationKind: 'despesa',
        simulationAmountCents: 7000,
      };
      const missingAmount = await post('Posso comprar um almoço hoje?');
      assert.equal(missingAmount.json.simulationRejected, true);
      assert.equal(missingAmount.json.analysis.amountCents, undefined);

      // Tipo incorreto de operação (compra retornada como reserva / aporte retornado como despesa)
      nextMock = {
        replyText: 'Aporte simulado.',
        simulationKind: 'reserva',
        simulationAmountCents: 9000,
      };
      const wrongTypePurchase = await post('Posso gastar R$ 90 no jantar?');
      assert.equal(wrongTypePurchase.json.simulationRejected, true);

      nextMock = {
        replyText: 'Despesa simulada.',
        simulationKind: 'despesa',
        simulationAmountCents: 25000,
      };
      const wrongTypeReserve = await post('Quero guardar R$ 250 na reserva');
      assert.equal(wrongTypeReserve.json.simulationRejected, true);

      // Valores fora dos limites (-100, float, acima de MAX_SIMULATION_CENTS)
      for (const invalidCents of [-100, 99.5, 500_000_000_000]) {
        nextMock = {
          replyText: 'Fora dos limites.',
          simulationKind: 'despesa',
          simulationAmountCents: invalidCents,
        };
        const outOfBounds = await post('Posso gastar R$ 100?');
        assert.equal(outOfBounds.json.simulationRejected, true);
        assert.equal(outOfBounds.json.analysis.amountCents, undefined);
      }

      // Saldo mencionado + valor de compra: aceita apenas o valor da compra (R$ 100), rejeita se retornar o saldo (R$ 500)
      nextMock = {
        replyText: 'Simulação incorreta usando saldo.',
        simulationKind: 'despesa',
        simulationAmountCents: 50000,
      };
      const wrongBalanceSim = await post('Tenho R$ 500, posso gastar R$ 100?');
      assert.equal(wrongBalanceSim.json.simulationRejected, true);

      nextMock = {
        replyText: 'Simulação correta da compra de R$ 100,00.',
        simulationKind: 'despesa',
        simulationAmountCents: 10000,
        suggestedDescription: 'Compra',
        suggestedCategoryId: 'cat-ali',
      };
      const rightPurchaseSim = await post('Tenho R$ 500, posso gastar R$ 100?');
      assert.equal(rightPurchaseSim.json.simulationRejected, undefined);
      assert.equal(rightPurchaseSim.json.analysis.amountCents, 10000);
    }
  );
});

// ============================================================================
// 5. PERSISTÊNCIA SQL, AUTENTICAÇÃO, CSRF, RECUPERAÇÃO, MIGRAÇÃO E BILLING
// ============================================================================

import crypto from 'node:crypto';
import { createEmptyWorkspace } from './src/data/seedData.ts';

function extractCookieHeader(setCookieRaw: string | null): string {
  assert.ok(setCookieRaw, 'Cookie de sessão deve ser emitido');
  return setCookieRaw.split(';')[0];
}

test('API Express / Auth & Persistência SQL: cadastro, login, CSRF, isolamento, reset de senha, migração local, billing e IA verificada no servidor', async () => {
  await withServer(
    {
      sqlitePath: ':memory:',
      apiKeyOverride: 'key-db-verified',
      rateLimiter: new InMemoryRateLimitStore({ maxRequests: 200, windowMs: 60_000 }),
      geminiClientFactory: makeOkGeminiFactory({
        replyText: 'Contexto verificado pelo servidor.',
        simulationKind: 'nenhum',
        simulationAmountCents: 0,
      }),
    },
    async (baseUrl) => {
      // Health check & contas demo públicas (sem vazar hashes)
      const health = await (await fetch(`${baseUrl}/api/health`)).json() as Record<string, unknown>;
      assert.equal(health.ok, true);
      assert.equal(health.dbDialect, 'sqlite');

      const accountsJson = (await (await fetch(`${baseUrl}/api/auth/accounts`)).json()) as {
        accounts: Array<Record<string, unknown>>;
      };
      assert.ok(accountsJson.accounts.length >= 2);
      assert.equal('passwordHash' in accountsJson.accounts[0], false);

      // Rejeita workspace sem sessão (401)
      const unauthWs = await fetch(`${baseUrl}/api/workspace`);
      assert.equal(unauthWs.status, 401);

      // Cadastro com senha fraca -> 400
      const weakReg = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Marina Silva',
          email: 'marina@teto.app',
          password: '123',
        }),
      });
      assert.equal(weakReg.status, 400);

      // Cadastro válido -> 201 + cookie HttpOnly
      const regRes = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Marina Silva',
          email: 'marina@teto.app',
          password: 'segura2026',
        }),
      });
      assert.equal(regRes.status, 201);
      const marinaCookie = extractCookieHeader(regRes.headers.get('set-cookie'));
      const setCookieRaw = regRes.headers.get('set-cookie') ?? '';
      assert.match(setCookieRaw, /HttpOnly/i);
      const regBody = (await regRes.json()) as {
        user: { id: string; email: string; isDemo: boolean };
        workspace: ReturnType<typeof createEmptyWorkspace>;
      };
      assert.equal(regBody.user.email, 'marina@teto.app');
      assert.equal(regBody.user.isDemo, false);

      // E-mail duplicado -> 409
      const dupReg = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Marina Duplicada',
          email: 'marina@teto.app',
          password: 'segura2026',
        }),
      });
      assert.equal(dupReg.status, 409);

      // Bloqueio demo para conta não-demo -> 403
      const blockedDemoForReal = await fetch(`${baseUrl}/api/auth/demo`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: regBody.user.id }),
      });
      assert.equal(blockedDemoForReal.status, 403);

      // CSRF: mutação com cookie sem X-Requested-With / Origin -> 403
      const csrfBlocked = await fetch(`${baseUrl}/api/workspace`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Cookie: marinaCookie,
        },
        body: JSON.stringify({ workspace: regBody.workspace }),
      });
      assert.equal(csrfBlocked.status, 403);

      // Tentativa de adulterar plano pelo PUT /api/workspace deve manter plano autoritativo ('free')
      const tamperedWorkspace = {
        ...regBody.workspace,
        profile: { ...regBody.workspace.profile, plan: 'premium' as const },
        transactions: [
          {
            id: 'tx-marina-1',
            type: 'receita' as const,
            description: 'Salário Marina',
            amountCents: 350000,
            date: '2026-11-05',
            categoryId: 'cat-salario',
            status: 'pago' as const,
            createdAt: '2026-11-05T10:00:00Z',
          },
        ],
      };
      const putWs = await fetch(`${baseUrl}/api/workspace`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Cookie: marinaCookie,
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: JSON.stringify({ workspace: tamperedWorkspace }),
      });
      assert.equal(putWs.status, 200);
      const putWsJson = (await putWs.json()) as {
        workspace: ReturnType<typeof createEmptyWorkspace>;
      };
      assert.equal(putWsJson.workspace.profile.plan, 'free');
      assert.equal(putWsJson.workspace.transactions.length, 1);

      // Recarregamento via GET /api/auth/me preserva a transação e o plano autoritativo
      const meAfterSave = await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Cookie: marinaCookie },
      });
      assert.equal(meAfterSave.status, 200);
      const meJson = (await meAfterSave.json()) as {
        workspace: ReturnType<typeof createEmptyWorkspace>;
      };
      assert.equal(meJson.workspace.transactions[0].id, 'tx-marina-1');

      // AI status e assistant autenticados via sessão do banco -> contextTrust = 'server-verified'
      const aiStatus = (await (
        await fetch(`${baseUrl}/api/ai/status`, { headers: { Cookie: marinaCookie } })
      ).json()) as Record<string, unknown>;
      assert.equal(aiStatus.authMode, 'session-verified');
      assert.equal(aiStatus.contextTrust, 'server-verified');

      const aiRes = await fetch(`${baseUrl}/api/ai/assistant`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: marinaCookie,
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: JSON.stringify({
          prompt: 'Qual meu teto atual?',
          financialContext: makeContext(),
        }),
      });
      assert.equal(aiRes.status, 200);
      const aiBody = (await aiRes.json()) as Record<string, unknown>;
      assert.equal(aiBody.contextTrust, 'server-verified');

      // Isolamento entre contas: Lucas demo não enxerga dados de Marina
      const lucasDemoRes = await fetch(`${baseUrl}/api/auth/demo`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: 'demo-lucas', rememberMe: true }),
      });
      assert.equal(lucasDemoRes.status, 200);
      const lucasCookie = extractCookieHeader(lucasDemoRes.headers.get('set-cookie'));
      const lucasWs = (await (
        await fetch(`${baseUrl}/api/workspace`, { headers: { Cookie: lucasCookie } })
      ).json()) as { workspace: ReturnType<typeof createEmptyWorkspace> };
      assert.equal(
        lucasWs.workspace.transactions.some((t) => t.id === 'tx-marina-1'),
        false
      );

      // Migração local: preview & import para conta vazia (ou overwrite explícito)
      const localLegacyWs = createEmptyWorkspace({ name: 'Marina Local', email: 'old@local' });
      localLegacyWs.transactions.push({
        id: 'tx-local-legacy',
        type: 'despesa',
        description: 'Café Migrado',
        amountCents: 1800,
        date: '2026-11-12',
        categoryId: 'cat-alimentacao',
        budgetKind: 'livre',
        status: 'pago',
        createdAt: '2026-11-12T10:00:00Z',
      });
      const prevRes = await fetch(`${baseUrl}/api/workspace/migrate-local/preview`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: marinaCookie,
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: JSON.stringify({
          items: [
            {
              sourceKey: 'teto_workspace_v2_acc_old',
              accountName: 'Marina Local',
              accountEmail: 'old@local',
              workspace: localLegacyWs,
            },
          ],
        }),
      });
      assert.equal(prevRes.status, 200);
      const prevJson = (await prevRes.json()) as { serverHasData: boolean; previews: Array<Record<string, unknown>> };
      assert.equal(prevJson.serverHasData, true);
      assert.equal(prevJson.previews[0].transactionsCount, 1);

      // replace_if_empty quando servidor já tem dados -> 409 exigindo confirmação explícita
      const blockedReplace = await fetch(`${baseUrl}/api/workspace/migrate-local/import`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: marinaCookie,
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: JSON.stringify({ workspace: localLegacyWs, mode: 'replace_if_empty' }),
      });
      assert.equal(blockedReplace.status, 409);

      // Billing preview sem secret configurado -> 501 no webhook + preview_demo honesto
      const checkoutPreview = await fetch(`${baseUrl}/api/billing/checkout-session`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: marinaCookie,
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: JSON.stringify({ plan: 'premium', paymentMethod: 'pix' }),
      });
      assert.equal(checkoutPreview.status, 200);
      const checkoutJson = (await checkoutPreview.json()) as {
        billing: { status: string; plan: string };
      };
      assert.equal(checkoutJson.billing.status, 'preview_demo');
      assert.equal(checkoutJson.billing.plan, 'premium');

      const unconfiguredWebhook = await fetch(`${baseUrl}/api/billing/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: regBody.user.id, plan: 'premium', status: 'active_paid' }),
      });
      assert.equal(unconfiguredWebhook.status, 501);

      // Com PAYMENT_WEBHOOK_SECRET configurado: checkout inicia pending_checkout e webhook HMAC válido libera active_paid
      const prevWebhookSecret = process.env.PAYMENT_WEBHOOK_SECRET;
      process.env.PAYMENT_WEBHOOK_SECRET = 'whsec_test_123';
      try {
        const pendingRes = await fetch(`${baseUrl}/api/billing/checkout-session`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: marinaCookie,
            'X-Requested-With': 'XMLHttpRequest',
          },
          body: JSON.stringify({ plan: 'premium', paymentMethod: 'cartao' }),
        });
        assert.equal(pendingRes.status, 200);
        const pendingJson = (await pendingRes.json()) as {
          billing: { status: string; plan: string };
        };
        assert.equal(pendingJson.billing.status, 'pending_checkout');
        assert.equal(pendingJson.billing.plan, 'free');

        const webhookPayload = JSON.stringify({
          userId: regBody.user.id,
          plan: 'premium',
          status: 'active_paid',
          paymentMethod: 'cartao',
          externalId: 'sub_test_1',
        });
        const badWebhook = await fetch(`${baseUrl}/api/billing/webhook`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Teto-Signature': 'assinatura-invalida',
          },
          body: webhookPayload,
        });
        assert.equal(badWebhook.status, 401);

        const goodSig = crypto
          .createHmac('sha256', 'whsec_test_123')
          .update(webhookPayload)
          .digest('hex');
        const goodWebhook = await fetch(`${baseUrl}/api/billing/webhook`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Teto-Signature': goodSig,
          },
          body: webhookPayload,
        });
        assert.equal(goodWebhook.status, 200);
        const goodWebhookJson = (await goodWebhook.json()) as {
          billing: { status: string; plan: string };
        };
        assert.equal(goodWebhookJson.billing.status, 'active_paid');
        assert.equal(goodWebhookJson.billing.plan, 'premium');
      } finally {
        if (prevWebhookSecret === undefined) {
          delete process.env.PAYMENT_WEBHOOK_SECRET;
        } else {
          process.env.PAYMENT_WEBHOOK_SECRET = prevWebhookSecret;
        }
      }

      // Recuperação de senha: gera token único, redefine senha, invalida sessão anterior e bloqueia reuso do token
      const forgotRes = await fetch(`${baseUrl}/api/auth/forgot-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'marina@teto.app' }),
      });
      assert.equal(forgotRes.status, 200);
      const forgotJson = (await forgotRes.json()) as { previewToken?: string };
      assert.ok(forgotJson.previewToken);

      const resetRes = await fetch(`${baseUrl}/api/auth/reset-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: forgotJson.previewToken,
          newPassword: 'novaSenha2027',
        }),
      });
      assert.equal(resetRes.status, 200);

      // Sessão antiga foi revogada ao redefinir a senha
      const oldCookieRevoked = await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Cookie: marinaCookie },
      });
      assert.equal(oldCookieRevoked.status, 401);

      // Reuso do mesmo token é rejeitado
      const reuseToken = await fetch(`${baseUrl}/api/auth/reset-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: forgotJson.previewToken,
          newPassword: 'outraSenha2027',
        }),
      });
      assert.equal(reuseToken.status, 400);

      // Senha antiga falha, senha nova autentica
      const wrongPassLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'marina@teto.app', password: 'segura2026' }),
      });
      assert.equal(wrongPassLogin.status, 401);

      const newPassLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'marina@teto.app', password: 'novaSenha2027' }),
      });
      assert.equal(newPassLogin.status, 200);
    }
  );
});

