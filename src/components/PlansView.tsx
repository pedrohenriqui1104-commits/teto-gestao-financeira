import { useState } from 'react';
import { addDaysISO, formatDateBR } from '../domain/formatters';
import type { PlanTier } from '../domain/types';
import { StitchShell, type AppView, type ToastNotice } from './StitchShell';

interface PlansViewProps {
  currentPlan: PlanTier;
  referenceDate: string;
  onNavigate: (view: AppView) => void;
  onSelectPlan: (plan: PlanTier, paymentMethod?: 'pix' | 'cartao') => void;
  toasts: ToastNotice[];
}

export function PlansView({
  currentPlan,
  referenceDate,
  onNavigate,
  onSelectPlan,
  toasts,
}: PlansViewProps) {
  const [checkoutOpen, setCheckoutOpen] = useState(false);
  const [paymentMethod, setPaymentMethod] = useState<'pix' | 'cartao'>('pix');

  const isPremium = currentPlan === 'premium';
  const firstChargeDate = formatDateBR(addDaysISO(referenceDate, 7));

  return (
    <StitchShell
      activeView="plans"
      onNavigate={onNavigate}
      showBack
      backTo="dashboard"
      showBottomNav={false}
      title="Planos Teto Finance"
      subtitle="Modelo Freemium transparente"
      toasts={toasts}
    >
      {/* Value Proposition Header */}
      <section className="text-center space-y-2 pt-2">
        <span className="px-3 py-1 rounded-full bg-primary/20 text-accent font-headline text-label-sm font-bold border border-primary/30 uppercase tracking-wider inline-block">
          Modelo Freemium
        </span>
        <h2 className="font-headline text-headline-lg text-dark-on-surface font-extrabold">
          Decisões conscientes sem ansiedade financeira
        </h2>
        <p className="text-body-sm text-dark-on-surface-variant text-xs max-w-md mx-auto leading-relaxed">
          Controle diário gratuito com opção demonstrativa do plano Premium para análise de padrões e simulações com Teto IA.
        </p>
      </section>

      {/* Plan Cards Comparison */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-1 items-start">
        {/* Premium Plan */}
        <article className="p-5 rounded-lg bg-gradient-to-b from-[#24181B] via-dark-surface-variant to-dark-surface-variant border-2 border-primary relative shadow-xl overflow-hidden">
          <div className="absolute -right-10 -top-10 w-28 h-28 rounded-full bg-primary/20 blur-xl pointer-events-none" />

          <div className="flex items-start justify-between mb-3 gap-2">
            <div>
              <span className="px-2.5 py-0.5 rounded-full bg-primary text-on-primary text-[10px] font-bold uppercase tracking-wider">
                {isPremium ? 'Plano Ativo' : 'Simulação Demonstrativa'}
              </span>
              <h3 className="font-headline text-headline-md font-bold text-dark-on-surface mt-2">
                Plano Premium
              </h3>
              <p className="text-body-sm text-dark-on-surface-variant text-[11px]">
                Simulação Demonstrativa — recursos analíticos e Teto IA
              </p>
            </div>
            <div className="text-right flex-shrink-0">
              <div className="flex items-baseline justify-end gap-0.5">
                <span className="text-xs font-semibold text-accent">R$</span>
                <span className="font-headline text-headline-lg font-extrabold text-dark-on-surface tabular-nums">
                  19,90
                </span>
              </div>
              <span className="text-[10px] text-dark-on-surface-variant">/mês</span>
            </div>
          </div>

          <ul className="space-y-2.5 py-3 border-t border-dark-outline/70 my-2 text-[12px]">
            <li className="flex items-start gap-2 text-dark-on-surface">
              <span className="material-symbols-outlined text-primary text-base flex-shrink-0 mt-0.5">
                check_circle
              </span>
              <span>
                <strong>Tudo do Plano Gratuito</strong>
              </span>
            </li>
            <li className="flex items-start gap-2 text-dark-on-surface">
              <span className="material-symbols-outlined text-primary text-base flex-shrink-0 mt-0.5">
                check_circle
              </span>
              <span>
                Radar de Microgastos Invisíveis (padrões por categoria e frequência)
              </span>
            </li>
            <li className="flex items-start gap-2 text-dark-on-surface">
              <span className="material-symbols-outlined text-primary text-base flex-shrink-0 mt-0.5">
                check_circle
              </span>
              <span>
                Relatórios avançados de consumo semanal e exportação em CSV
              </span>
            </li>
            <li className="flex items-start gap-2 text-dark-on-surface">
              <span className="material-symbols-outlined text-primary text-base flex-shrink-0 mt-0.5">
                check_circle
              </span>
              <span>
                Metas financeiras ilimitadas e alertas internos preventivos
              </span>
            </li>
            <li className="flex items-start gap-2 text-dark-on-surface">
              <span className="material-symbols-outlined text-primary text-base flex-shrink-0 mt-0.5">
                check_circle
              </span>
              <span>
                Assistente Financeiro Teto IA (simulações de compras à vista, parceladas e aportes)
              </span>
            </li>
          </ul>

          <div className="pt-2 space-y-2">
            {isPremium ? (
              <div className="space-y-2">
                <div className="w-full py-3 px-4 rounded-DEFAULT bg-success/15 border border-success/40 text-success font-headline text-label-md font-bold flex items-center justify-center gap-2">
                  <span className="material-symbols-outlined text-lg">verified</span>
                  <span>Assinatura Teto Premium Ativa</span>
                </div>
                <button
                  type="button"
                  onClick={() => onSelectPlan('free')}
                  className="w-full py-2 px-4 rounded-DEFAULT bg-dark-surface border border-dark-outline text-[11px] text-dark-on-surface-variant hover:text-dark-on-surface font-semibold"
                >
                  Voltar para Plano Gratuito
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setCheckoutOpen(true)}
                className="w-full py-3.5 px-4 rounded-DEFAULT bg-primary text-on-primary font-headline text-label-md font-bold shadow-lg shadow-primary/30 hover:bg-accent flex items-center justify-center gap-2 transition-all active:scale-[0.98]"
              >
                <span>Testar Plano Premium (Demo)</span>
                <span className="material-symbols-outlined text-lg">arrow_forward</span>
              </button>
            )}
            <p className="text-[10px] text-dark-on-surface-variant text-center">
              Simulação acadêmica local (nenhuma cobrança real é realizada).
            </p>
          </div>
        </article>

        {/* Free Plan */}
        <article className="p-5 rounded-lg bg-dark-surface-variant border border-dark-outline">
          <div className="flex items-start justify-between mb-2">
            <div>
              <h3 className="font-headline text-headline-sm font-bold text-dark-on-surface">
                Plano Gratuito
              </h3>
              <p className="text-body-sm text-dark-on-surface-variant text-[11px]">
                Essencial para o controle diário do orçamento
              </p>
            </div>
            <div className="text-right">
              <span className="font-headline text-headline-sm font-bold text-dark-on-surface">
                R$ 0/mês
              </span>
              <p className="text-[10px] text-dark-on-surface-variant">sempre grátis</p>
            </div>
          </div>

          <ul className="space-y-2 py-3 border-t border-dark-outline/70 my-2 text-[12px] text-dark-on-surface-variant">
            <li className="flex items-start gap-2">
              <span className="material-symbols-outlined text-dark-on-surface-variant text-base flex-shrink-0 mt-0.5">
                check
              </span>
              <span>Painel do Teto Gastável Diário (cálculo automático com truncamento conservador)</span>
            </li>
            <li className="flex items-start gap-2">
              <span className="material-symbols-outlined text-dark-on-surface-variant text-base flex-shrink-0 mt-0.5">
                check
              </span>
              <span>Registro manual rápido com sugestão de categoria por palavras-chave</span>
            </li>
            <li className="flex items-start gap-2">
              <span className="material-symbols-outlined text-dark-on-surface-variant text-base flex-shrink-0 mt-0.5">
                check
              </span>
              <span>Extrato completo com filtros, edição, quitação (pago/pendente) e estorno</span>
            </li>
            <li className="flex items-start gap-2">
              <span className="material-symbols-outlined text-dark-on-surface-variant text-base flex-shrink-0 mt-0.5">
                check
              </span>
              <span>Controle de despesas recorrentes, parcelamentos (até 48x) e reserva virtual com metas básicas</span>
            </li>
            <li className="flex items-start gap-2">
              <span className="material-symbols-outlined text-dark-on-surface-variant text-base flex-shrink-0 mt-0.5">
                check
              </span>
              <span>Backup e restauração local em JSON</span>
            </li>
          </ul>

          <div className="pt-1">
            <button
              type="button"
              disabled={!isPremium}
              onClick={() => onSelectPlan('free')}
              className={`w-full py-2.5 px-4 rounded-DEFAULT border font-headline text-label-sm font-medium ${
                !isPremium
                  ? 'bg-dark-surface border-dark-outline text-dark-on-surface-variant cursor-default'
                  : 'bg-dark-surface border-dark-outline text-dark-on-surface hover:border-primary/50'
              }`}
            >
              {!isPremium ? 'Seu Plano Atual' : 'Selecionar Plano Gratuito'}
            </button>
          </div>
        </article>
      </div>

      {/* Trust signals & cancellation note */}
      <div className="p-4 rounded-DEFAULT bg-dark-surface-variant/40 border border-dark-outline/60 text-center space-y-1.5">
        <div className="flex items-center justify-center gap-2 text-dark-on-surface text-label-sm font-semibold">
          <span className="material-symbols-outlined text-success text-base">verified</span>
          <span>Alterne entre Gratuito e Premium a qualquer momento</span>
        </div>
        <p className="text-[11px] text-dark-on-surface-variant">
          Simulação acadêmica local (nenhuma cobrança real é realizada).
        </p>
      </div>

      {/* Checkout Modal */}
      {checkoutOpen && (
        <div
          className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="checkout-modal-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) setCheckoutOpen(false);
          }}
        >
          <div className="w-full max-w-sm max-h-[90vh] overflow-y-auto bg-dark-surface-variant border border-primary/50 rounded-xl p-5 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between border-b border-dark-outline pb-3">
              <div className="flex items-center gap-2">
                <span className="material-symbols-outlined text-primary text-xl">
                  workspace_premium
                </span>
                <h3 id="checkout-modal-title" className="font-headline text-headline-sm text-dark-on-surface font-bold">
                  Ativar Premium (Demo)
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setCheckoutOpen(false)}
                aria-label="Fechar checkout"
                className="w-8 h-8 rounded-full bg-dark-surface text-dark-on-surface-variant hover:text-dark-on-surface flex items-center justify-center"
              >
                <span className="material-symbols-outlined text-base">close</span>
              </button>
            </div>

            <div className="p-3 rounded bg-dark-surface border border-primary/30 space-y-1.5">
              <div className="flex justify-between text-xs">
                <span className="text-dark-on-surface-variant">Plano Selecionado:</span>
                <span className="font-bold text-dark-on-surface">Teto Premium Mensal</span>
              </div>
              <div className="flex justify-between text-xs">
                <span className="text-dark-on-surface-variant">Período de Teste (Demo):</span>
                <span className="font-bold text-success">7 dias grátis</span>
              </div>
              <div className="flex justify-between text-xs border-t border-dark-outline pt-1">
                <span className="text-dark-on-surface-variant">
                  Valor de referência ({firstChargeDate}):
                </span>
                <span className="font-bold text-accent tabular-nums">R$ 19,90/mês</span>
              </div>
            </div>

            <div className="space-y-2">
              <span className="text-[11px] text-dark-on-surface-variant block">
                Forma de Pagamento (Simulação Demonstrativa)
              </span>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setPaymentMethod('pix')}
                  className={`p-2.5 rounded border text-center text-xs font-bold transition-colors ${
                    paymentMethod === 'pix'
                      ? 'bg-primary/20 border-primary text-dark-on-surface'
                      : 'bg-dark-surface border-dark-outline text-dark-on-surface-variant'
                  }`}
                >
                  Pix (Demo)
                </button>
                <button
                  type="button"
                  onClick={() => setPaymentMethod('cartao')}
                  className={`p-2.5 rounded border text-center text-xs font-bold transition-colors ${
                    paymentMethod === 'cartao'
                      ? 'bg-primary/20 border-primary text-dark-on-surface'
                      : 'bg-dark-surface border-dark-outline text-dark-on-surface-variant'
                  }`}
                >
                  Cartão (Demo)
                </button>
              </div>
            </div>

            <p className="text-[11px] text-warning bg-warning/10 border border-warning/30 rounded p-2.5 text-center leading-snug">
              Simulação acadêmica local (nenhuma cobrança real é realizada).
            </p>

            <div className="flex gap-2 pt-1">
              <button
                type="button"
                onClick={() => setCheckoutOpen(false)}
                className="flex-1 py-2.5 rounded-DEFAULT bg-dark-surface border border-dark-outline text-xs text-dark-on-surface font-semibold"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={() => {
                  onSelectPlan('premium', paymentMethod);
                  setCheckoutOpen(false);
                }}
                className="flex-1 py-2.5 rounded-DEFAULT bg-primary text-on-primary text-xs font-bold hover:bg-accent"
              >
                Confirmar Simulação
              </button>
            </div>
          </div>
        </div>
      )}
    </StitchShell>
  );
}
