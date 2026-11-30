# TETO — Gestão e Liberdade Financeira

Plataforma web de gestão financeira pessoal centrada no cálculo automático do **Teto Gastável Diário** (`Daily Ceiling`), controle de receitas, despesas fixas e variáveis, parcelamentos, recorrências, estornos auditáveis e gestão integrada de Reserva Financeira e Metas.

> **Status do projeto:** **MVP com correções de estabilidade e integridade concluídas**, preparado para uma próxima fase de desenvolvimento rumo à produção (autenticação e banco de dados em backend dedicado).

---

## 1. Como funciona o Motor Financeiro (`ceilingEngine`)

Todas as métricas compartilhadas pelo Dashboard, Extrato, Relatórios, Metas/Reserva, Evolução Diária e Teto IA partem de uma única fonte de verdade em `src/domain/ceilingEngine.ts`:

- **Dinheiro em centavos inteiros:** todas as movimentações, saldos, parcelamentos e projeções operam com inteiros (`amountCents`), evitando erros de arredondamento de ponto flutuante.
- **Truncamento do Teto Diário:** `truncateCentsPerDay(availableCents, remainingDays)` usa `Math.trunc(availableCents / remainingDays)` — **nunca arredonda para cima**. Quando `availableCents <= 0` ou `remainingDays <= 0`, retorna `R$ 0,00` (`0`).
- **Fórmula do Teto no Ciclo (`calculateDailyCeiling`):**
  1. `carryoverBeforePeriodCents`: receitas pagas anteriores ao ciclo menos despesas pagas anteriores ao ciclo menos movimentos líquidos da reserva anteriores ao ciclo.
  2. `periodRevenuesCents`: receitas **pagas** no ciclo (receitas `pendente` ficam segregadas em `periodPendingRevenuesCents` e não entram como caixa recebido).
  3. `periodPaidExpensesCents` e `periodPendingExpensesCents`: despesas ativas do ciclo (itens `cancelado` e lançamentos `isReversal` são ignorados no somatório).
  4. `periodReserveNetCents`: aportes positivos reduzem o dinheiro livre do ciclo; resgates positivos retornam saldo ao dinheiro livre **sem contar como nova receita**.
  5. `availableToSpendCents = carryoverBeforePeriodCents + periodRevenuesCents - periodPaidExpensesCents - periodPendingExpensesCents - periodReserveNetCents`.
  6. `remainingDays`: diferença inclusiva de dias entre `referenceDate` e `periodEnd` (ou `0` se o ciclo já fechou).
  7. `dailyCeilingCents = truncateCentsPerDay(availableToSpendCents, remainingDays)`.
- **Recorrências, Parcelamentos e Estornos:**
  - `expandTransactionsThroughDate`: projeta ocorrências virtuais respeitando `active`, `startDate`, `endDate`, `skippedOccurrenceKeys` e ocorrências já materializadas (sem duplicação).
  - `generateInstallments`: divide o total em centavos inteiros garantindo soma exata nas primeiras parcelas e limite máximo de **48 parcelas**.
  - `createReversalPair`: cancela a transação original e gera um lançamento de estorno vinculado (`relatedTransactionId` e `reversedById`), bloqueando estornos duplicados.
  - **Estornos auditáveis na Reserva (`reverseReserveMovementOperation`) e Correção em Metas Arquivadas (`correctArchivedGoalReserveMovementOperation`):** cancelar uma movimentação da reserva não apaga o registro físico — marca o original como `status: 'cancelado'` (`reversedById`), grava um registro de estorno (`isReversal: true`, `relatedMovementId`), atualiza a meta ativa vinculada com lançamento corretivo no ledger e mantém ambos fora dos cálculos de saldo e evolução diária. Movimentações vinculadas a metas já arquivadas bloqueiam o estorno comum e exigem chamada explícita a `correctArchivedGoalReserveMovementOperation(..., { confirmed: true })`, mantendo a meta arquivada (`isArchived: true`, `savedCents: 0`) e seu histórico de alocações original intacto enquanto ajusta apenas a reserva livre.
- **Consistência entre Reserva e Metas (`analyzeReserveGoalConsistency` / `previewGoalReserveReconciliation`):**
  - Garante que o total alocado em metas ativas nunca ultrapasse o saldo real da reserva acumulada.
  - Aportes e retiradas em metas distinguem explicitamente origem/destino (`teto_livre` vs `reserva_livre`) e transferências entre metas preservam o saldo total da reserva.
  - **Arquivamento não destrutivo de metas (`archiveGoalOperation` / `deleteGoalOperation`):** metas encerradas são marcadas com `isArchived: true` e `archivedAt`, devolvem automaticamente eventual saldo para a reserva livre via `devolucao_reserva` e preservam integralmente todo o histórico de `GoalAllocation` e vínculos em `reserveMovements`.
  - A conciliação calcula prévia determinística por rateio proporcional independente da ordem de `state.goals`, exige confirmação geral explícita (`confirmed: true`) para qualquer alteração estrutural/quarentena/vínculo (impedindo que `confirmBalanceAdjustment: true` isolado autorize remoção ou alteração de histórico) e preserva integralmente registros rejeitados, duplicados ou órfãos em `state.reconciliationQuarantine` (consultável via `getReconciliationQuarantineEntries`) sem dupla contabilização.
- **Ordenação Determinística (`sortTransactions` / `sortReserveMovements`):**
  - Ordena por `date` (decrescente), depois por `occurredAt` (`HH:MM`, somente quando ambos os registros possuem horário válido — nunca usa `createdAt`), depois por `amountCents` (decrescente) e por fim por `description` (ordem alfabética `pt-BR`).

---

## 2. Arquitetura do Projeto

```text
├── server.ts                      # Servidor Express + Vite/dist + proxy /api/ai/* com validação exata
├── server.test.ts                 # Suíte independente da API Express (auth, Gemini, segurança, rate limit e validação)
├── .env.example                   # Variáveis suportadas (GEMINI_API_KEY, PORT, TRUST_PROXY, ALLOW_UNAUTHENTICATED_AI_DEMO)
├── src/
│   ├── App.tsx                    # Orquestração de sessão, views, prévia de conciliação e commits no storage
│   ├── domain/
│   │   ├── types.ts               # Modelos do domínio (WorkspaceState v3, GoalAllocation, ReconciliationQuarantineEntry)
│   │   ├── formatters.ts          # Formatação BRL, datas ISO, dias úteis e horários HH:MM
│   │   ├── promptInterpreter.ts   # Extração monetária, desambiguação de intenção e validação Gemini
│   │   ├── ceilingEngine.ts       # Motor financeiro, ordenação, consistência e simulador local
│   │   ├── operations.ts          # Operações puras, IDs únicos, auditoria, quarentena e conciliação de metas
│   │   └── ceilingEngine.test.ts  # Suíte de testes de domínio e repositório (node:test via tsx)
│   ├── data/
│   │   └── seedData.ts            # Categorias padrão, contas demo e workspaces iniciais v3
│   ├── storage/
│   │   └── repository.ts          # Persistência localStorage, migração v1/v2→v3, quarentena, backup e recuperação
│   └── components/                # Interfaces React + Tailwind CSS v4 (sem alterar identidade visual)
```

---

## 3. Teto IA (Gemini no Servidor + Simulador Local Seguro)

- As chamadas à API Gemini ficam exclusivamente no backend (`server.ts`, rotas `GET /api/ai/status` e `POST /api/ai/assistant`) utilizando `@google/genai`, com `GEMINI_API_KEY` lida apenas de variáveis de ambiente no servidor, timeout ativo em nível de Promise (`DEFAULT_GEMINI_TIMEOUT_MS = 12_000`), rejeição explícita de respostas vazias, modelo primário `gemini-4-hydrogen` e fallback controlado único para `gemini-3.1-flash-lite` apenas em erros transitórios/indisponibilidade (abortando imediatamente em `401`/`403`/`API_KEY_INVALID`).
- **Contexto informado pelo cliente (não verificado):** tanto o prompt enviado ao modelo quanto `/api/ai/status` declaram explicitamente `contextTrust: 'client-reported-unverified'` — o servidor nunca afirma que os dados enviados pelo navegador são dados bancários confirmados nem permite ao modelo criar ou confirmar lançamentos.
- **Validação exata no servidor:** `promptInterpreter.ts` e `server.ts` extraem os valores monetários informados pelo usuário, distinguindo saldo mencionado, compra, aporte, comparações (`ou`) e perguntas informativas, rejeitando automaticamente qualquer simulação em que o modelo invente ou altere `simulationAmountCents`, `simulationKind` ou categorias inválidas.
- **Segurança da API e guarda de produção:** limite rígido de payload (`32kb`), rejeição de campos inesperados e datas inválidas, contrato preparado para autenticação (`authenticateRequest` / `SessionVerifier`), bloqueio com HTTP `403` em `NODE_ENV=production` quando não há `authenticateRequest` nem `ALLOW_UNAUTHENTICATED_AI_DEMO=true`, validação estrita de IP com `node:net` (`isIP`) quando `TRUST_PROXY=true`, headers `X-RateLimit-*`/`Retry-After` e `InMemoryRateLimitStore` com limpeza de janelas expiradas e teto de entradas em memória (`20 requisições/minuto`).
- Caso `GEMINI_API_KEY` não esteja configurada, haja indisponibilidade ou o acesso Gemini esteja bloqueado em produção sem sessão autenticada, a interface utiliza o **simulador financeiro local** (`analyzeAssistantPrompt` em `src/domain/ceilingEngine.ts`), sem inventar valores nem alterar lançamentos.

---

## 4. Persistência, Backup e Recuperação Segura

- Os dados são persistidos por conta no navegador (`localStorage`), com versionamento atual **v3** e migração automática de dados **v1/v2**.
- **Sem gravação automática destrutiva:** alterações só são confirmadas no estado React após gravação bem-sucedida (`commitWorkspaceResult`), exibindo alerta claro se o armazenamento local falhar (ex.: cota cheia).
- **Preservação em caso de corrupção:** se o JSON salvo estiver inválido ou exigir recuperação parcial (`loadForAccountSafe`), o snapshot bruto original é preservado localmente (`_corrupted_backup` / `_recovery_snapshot`) e pode ser baixado pela tela de Perfil.
- **Backup e Restauração:** `ProfileView` permite exportar JSON completo, importar backups validados estritamente (`validateAndParseBackupJson`) mantendo o isolamento do e-mail da conta ativa e, quando um arquivo for rejeitado na validação estrita, oferece recuperação parcial explícita (`recoverPartialBackupJson`) com prévia detalhada dos descartes e ajustes antes da confirmação.

---

## 5. Contas de Demonstração (MVP Local)

Para testar imediatamente na tela de login (clique único para perfis demo ou login tradicional):

| Perfil | E-mail | Senha | Plano Demo |
| --- | --- | --- | --- |
| **Lucas Gabriel** | `lucas.gabriel@email.com` | `teto@2026` | Gratuito |
| **Beatriz Souza** | `beatriz.souza@email.com` | `teto@2026` | Premium |

Você também pode criar novas contas locais pela tela de cadastro (mínimo de 8 caracteres com letras e números).

---

## 6. Limitações Conhecidas da Fase MVP e Próximos Passos

Este repositório opera com arquitetura local-first de MVP acadêmico. Antes de ir para produção multiusuário real, estão mapeados os seguintes passos:

1. **Autenticação e Sessão no Backend:** substituir a autenticação local (`localStorage` + SHA-256 no cliente) por backend com Argon2id/scrypt/bcrypt, tokens/sessões `HttpOnly` integrados ao `SessionVerifier` e recuperação de senha por e-mail.
2. **Banco de Dados Persistente:** migrar `WorkspaceState` do `localStorage` para banco relacional (PostgreSQL/Cloud SQL) ou Firestore com controle transacional de concorrência, eliminando a dependência de `contextTrust: 'client-reported-unverified'` nas chamadas de IA.
3. **Rate Limiting em Memória (Escopo e Limitações):** o `InMemoryRateLimitStore` em `server.ts` atua apenas no processo Node atual (escopo `in-memory-single-instance`). Os contadores são **perdidos ao reiniciar o servidor** e **não são compartilhados entre múltiplas réplicas/containers**. Antes de escalar horizontalmente em produção, substitua pela implementação do contrato `RateLimitStore` apoiada em Redis/store distribuído e/ou proxy reverso.
4. **Testes E2E:** complementar as suítes unitárias e de integração (`src/domain/ceilingEngine.test.ts` e `server.test.ts`) com testes de ponta a ponta no navegador (Playwright/Cypress).

---

## 7. Instalação, Execução e Verificação

**Pré-requisito:** Node.js `>= 22.18.0`.

1. Instalar dependências:
   ```bash
   npm install
   ```
2. (Opcional) Configurar variáveis de ambiente copiando `.env.example` para `.env`:
   ```bash
   cp .env.example .env
   ```
   Preencha `GEMINI_API_KEY` no `.env` se desejar ativar as respostas via Gemini (sem a chave, o simulador local funciona integralmente).
3. Rodar em modo de desenvolvimento (porta `3000`):
   ```bash
   npm run dev
   ```
4. Executar testes automatizados:
   ```bash
   npm test
   ```
5. Verificar tipagem TypeScript (`tsc --noEmit`):
   ```bash
   npm run lint
   ```
6. Gerar build de produção e iniciar servidor:
   ```bash
   npm run build
   npm start
   ```
