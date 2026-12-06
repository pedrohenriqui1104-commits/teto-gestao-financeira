# TETO FINANCE — MVP Acadêmico (UCSAL)

Plataforma web de educação e planejamento financeiro pessoal centrada no cálculo automático do **Teto Gastável Diário** — quanto o usuário pode gastar por dia até o fim do ciclo mensal, considerando receitas confirmadas, despesas fixas/livres, parcelamentos e reserva financeira.

---

## Objetivo do Produto

Reduzir a ansiedade financeira e o risco de estouro de orçamento antes do fim do mês por meio de:

- **Orçamento Reverso com Teto Diário:** calcula o saldo livre restante do ciclo e divide de forma inclusiva pelos dias restantes (incluindo o dia atual), com truncamento conservador em duas casas decimais (`Math.trunc` em centavos inteiros) e piso zero em situações de déficit.
- **Controle de Movimentações Manuais:** receitas, despesas fixas e livres, lançamentos parcelados, recorrências mensais e estorno contábil via par compensatório.
- **Reserva Financeira e Metas:** controle virtual de aportes, resgates e metas acoplado ao cálculo do saldo livre.
- **Relatórios e Diagnóstico:** consumo semanal do teto, distribuição por categoria, exportação em CSV e Radar de Microgastos Invisíveis (no modo Premium demonstrativo).
- **Assistente Teto IA (Educativo):** analisa o impacto de compras à vista, parceladas ou aportes no teto diário usando a API do Gemini no backend (`POST /api/ai/assistant`) com fallback automático para o **Simulador Local**.

---

## Arquitetura e Stack Real

- **Frontend:** React 19, TypeScript, Vite 8, Tailwind CSS v4
- **Backend:** Node.js + Express (`server.ts`) servindo o SPA em produção e expondo `/api/ai/status` e `/api/ai/assistant`
- **IA Generativa:** `@google/genai` executado exclusivamente no servidor (`GEMINI_API_KEY` nunca é exposta ao navegador)
- **Persistência:** `localStorage` no navegador do usuário (`src/storage/repository.ts`), com isolamento por conta e exportação/restauração de backup em JSON

---

## Persistência Local (`localStorage`) e Portabilidade

Neste MVP acadêmico, **não há banco de dados central em nuvem**. Todos os dados cadastrados ficam armazenados localmente no `localStorage` do navegador em uso:

- **Logout:** encerrar a sessão mantém os lançamentos salvos na conta local daquele navegador.
- **Outro dispositivo ou navegador:** os dados não sincronizam automaticamente; utilize **Exportar Backup JSON** e **Restaurar Backup JSON** na tela de Perfil para transferir sua carteira.
- **Limpar cache ou aba anônima:** limpar os dados do site apaga os registros locais.

---

## Como Executar Localmente

Pré-requisito: Node.js `>= 22.18.0`.

```bash
# 1. Instalar dependências
npm install

# 2. Executar em modo desenvolvimento (Vite + Express na porta 3000)
npm run dev

# 3. Verificação de tipos TypeScript
npm run lint

# 4. Executar suíte de testes unitários do motor financeiro
npm test

# 5. Gerar build de produção
npm run build

# 6. Iniciar servidor de produção
npm start
```

---

## Configuração da `GEMINI_API_KEY`

A variável `GEMINI_API_KEY` é **opcional** (veja `.env.example`):

- **Com `GEMINI_API_KEY` configurada no servidor:** `GET /api/ai/status` reporta o modo Gemini ativo e `POST /api/ai/assistant` consulta os modelos configurados no backend.
- **Sem `GEMINI_API_KEY` (ou em caso de indisponibilidade da API):** o sistema aciona automaticamente o **Simulador Local**, mantendo as simulações de impacto no teto diário e compras parceladas 100% funcionais.

---

## Limitações Conhecidas do MVP Acadêmico

- **Sem integração bancária ou Open Finance:** todos os lançamentos, metas e reservas são registros manuais de controle pessoal/virtual, sem custódia ou movimentação real de valores.
- **Sem OCR real por câmera:** o preenchimento rápido por comprovante utiliza um **Simulador Demonstrativo de Comprovante** (cenários pré-definidos ou texto colado).
- **Sem OAuth externo ou biometria nativa:** a autenticação é local no navegador (inclusive acesso rápido com contas de demonstração).
- **Sem cobrança real no Plano Premium:** a ativação do plano Premium (R$ 19,90/mês) é uma simulação acadêmica local para demonstração do modelo freemium.
- **Escopo estritamente educativo:** o Assistente Teto IA não recomenda investimentos, ativos financeiros, cartões de crédito, empréstimos ou produtos bancários.
