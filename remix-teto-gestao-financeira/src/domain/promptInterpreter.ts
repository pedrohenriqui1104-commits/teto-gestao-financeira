export const MAX_SIMULATION_CENTS = 100_000_000; // R$ 1.000.000,00

export type MonetaryMentionRole = 'despesa' | 'reserva' | 'saldo' | 'neutro';

export interface MonetaryMention {
  amountCents: number;
  rawText: string;
  role: MonetaryMentionRole;
}

export type PromptInterpretationKind =
  | 'single_simulation'
  | 'missing_amount'
  | 'ambiguous_comparison'
  | 'ambiguous_multiple'
  | 'saldo_only'
  | 'informative';

export interface PromptInterpretation {
  kind: PromptInterpretationKind;
  expectedAmountCents: number | null;
  expectedOperationKind: 'despesa' | 'reserva' | null;
  mentionedBalanceCents?: number;
  candidateAmountsCents: number[];
  mentions: MonetaryMention[];
  clarificationReason?: string;
}

export interface GeminiSimulationValidation {
  validSimulation: boolean;
  rejectedDivergence: boolean;
  simulationKind: 'nenhum' | 'despesa' | 'reserva';
  simulationAmountCents: number;
  rejectionReason?: string;
}

export function parseBRLTokenToCents(rawToken: string): number | null {
  const cleaned = rawToken.replace(/[^\d.,]/g, '').trim();
  if (!cleaned) return null;

  let normalized = cleaned;
  const commaCount = (cleaned.match(/,/g) ?? []).length;
  const dotCount = (cleaned.match(/\./g) ?? []).length;

  if (commaCount > 1) return null;

  if (commaCount === 1) {
    normalized = cleaned.replace(/\./g, '').replace(',', '.');
  } else if (dotCount > 1) {
    if (/^\d{1,3}(?:\.\d{3})+$/.test(cleaned)) {
      normalized = cleaned.replace(/\./g, '');
    } else {
      return null;
    }
  } else if (dotCount === 1) {
    const [, decimals = ''] = cleaned.split('.');
    if (decimals.length === 3 && /^\d{1,3}\.\d{3}$/.test(cleaned)) {
      normalized = cleaned.replace('.', '');
    } else if (decimals.length > 2) {
      return null;
    }
  }

  if (!/^\d+(?:\.\d{1,2})?$/.test(normalized)) return null;

  const [intPart, decPart = ''] = normalized.split('.');
  const cents = Number(intPart) * 100 + Number(decPart.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents) || cents <= 0 || cents > MAX_SIMULATION_CENTS) {
    return null;
  }
  return cents;
}

export function stripNonMonetaryPatterns(prompt: string): string {
  return prompt
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ') // datas ISO YYYY-MM-DD
    .replace(/\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/g, ' ') // datas DD/MM ou DD/MM/AAAA
    .replace(
      /\b\d{1,2}\s+de\s+(?:janeiro|fevereiro|mar[çc]o|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)(?:\s+de\s+\d{2,4})?\b/gi,
      ' '
    ) // datas por extenso
    .replace(/\b(?:de|em|ano)\s+(?:19|20)\d{2}\b/gi, ' ') // anos (ex: de 2026)
    .replace(/\b([01]?\d|2[0-3]):[0-5]\d\b/g, ' ') // horários HH:MM
    .replace(/\b\d+(?:[.,]\d+)?\s*(?:%|por\s*cento)\b/gi, ' ') // porcentagens
    .replace(/\b\d+\s*x\b/gi, ' ') // 12x, 3x
    .replace(/\bem\s+\d+\s+parcelas?\b/gi, ' ') // em 12 parcelas
    .replace(/\b(?:dia|em|ano)\s+\d{1,4}\b/gi, ' ') // dia 15
    .replace(
      /\b\d+\s+(?:dias?|parcelas?|vezes|pizzas?|caf[eé]s?|lanches?|roupas?|itens?|unidades?|coisas?|meses|m[eê]s|semanas?|anos?|pessoas?|contas?|boletos?|produtos?)\b/gi,
      ' '
    );
}

function lastMatchStart(text: string, regex: RegExp): number {
  let lastIdx = -1;
  const flags = regex.flags.includes('g') ? regex.flags : `${regex.flags}g`;
  const re = new RegExp(regex.source, flags);
  for (const m of text.matchAll(re)) {
    if (typeof m.index === 'number') {
      lastIdx = m.index;
    }
  }
  return lastIdx;
}

function classifyMentionRole(
  beforeContext: string,
  afterContext: string,
  fullNormPrompt: string
): MonetaryMentionRole {
  const before = beforeContext.toLowerCase();
  const after = afterContext.toLowerCase();

  // Separa apenas a cláusula imediatamente anterior quando houver pontuação forte
  const clauseBefore = before.split(/[.!?;,]/).pop() ?? before;

  const balanceCuePos = lastMatchStart(
    clauseBefore,
    /\b(?:tenho|possuo|estou\s+com|com\s+saldo(?:\s+de)?|meu\s+saldo(?:\s+[eé]\s+de)?|minha\s+reserva(?:\s+[eé]\s+de)?|conta\s+com|j[aá]\s+tenho)\b/gi
  );
  const reserveCuePos = lastMatchStart(
    clauseBefore,
    /\b(?:guardar|guardei|poupar|poupei|aportar|aportei|reservar|reservei|economizar|economizei|colocar\s+na\s+reserva|juntar|investir)\b/gi
  );
  const expenseCuePos = lastMatchStart(
    clauseBefore,
    /\b(?:gastar|gastei|gasto|pagar|paguei|cust[ao]|custa|comprar|comprei|pedir|pedi|despesa|lanche|pizza|roupa|delivery|cinema|uber|caf[eé]|algo\s+de|pre[çc]o\s+de|valor\s+de)\b/gi
  );

  const isBalanceTrailing =
    /^\s*(?:de\s+(?:saldo|reserva)|na\s+(?:conta|reserva)|guardados?|economizados?|livres?|dispon[ií]ve(?:l|is))\b/i.test(
      after
    );

  // Qual pista verbal está mais próxima antes do valor na mesma cláusula?
  if (
    reserveCuePos > expenseCuePos &&
    reserveCuePos > balanceCuePos &&
    clauseBefore.length - reserveCuePos <= 34
  ) {
    return 'reserva';
  }
  if (
    expenseCuePos > reserveCuePos &&
    expenseCuePos > balanceCuePos &&
    clauseBefore.length - expenseCuePos <= 34
  ) {
    return 'despesa';
  }
  if (
    balanceCuePos > reserveCuePos &&
    balanceCuePos > expenseCuePos &&
    clauseBefore.length - balanceCuePos <= 28
  ) {
    return 'saldo';
  }
  if (isBalanceTrailing) {
    return 'saldo';
  }

  if (/^\s*(?:na\s+reserva|para\s+a?\s*reserva|para\s+a?\s*meta)\b/i.test(after)) {
    return 'reserva';
  }

  if (
    /(guardar|guardei|poupar|poupei|aportar|aportei|economizar)/.test(fullNormPrompt) &&
    !/(gastar|gastei|comprar|comprei|pedir|pagar|paguei)/.test(fullNormPrompt)
  ) {
    return 'reserva';
  }
  if (
    /(pizza|delivery|lanche|roupa|compra|comprar|comprei|pedir|gastar|gastei|pagar|paguei|cinema|uber|caf[eé])/.test(
      fullNormPrompt
    )
  ) {
    return 'despesa';
  }

  return 'neutro';
}

export function extractMonetaryMentions(prompt: string): MonetaryMention[] {
  if (!prompt || typeof prompt !== 'string') return [];

  const sanitized = stripNonMonetaryPatterns(prompt);
  const fullNormPrompt = prompt.toLowerCase();

  // Regex combinada não-sobreposta da esquerda para a direita:
  // 1) Prefixado por R$
  // 2) Seguido de reais/real/contos/brl
  // 3) Decimal explícito PT-BR (XX,XX)
  // 4) Número contextual após verbo ou preposição monetária
  const numCore = String.raw`(\d{1,3}(?:\.\d{3})*(?:,\d{1,2})?|\d+(?:[.,]\d{1,2})?)`;
  const combinedRegex = new RegExp(
    [
      String.raw`r\$\s*${numCore}(?:\s*(?:reais|real|brl)\b)?`,
      String.raw`${numCore}\s*(?:reais|real|contos?|brl)\b`,
      String.raw`\b(\d{1,3}(?:\.\d{3})*,\d{2}|\d{1,6},\d{2})\b`,
      String.raw`(?:gastar|gastei|pagar|paguei|cust[ao]|custa|guardar|guardei|poupar|poupei|aportar|aportei|reservar|economizar|comprar|comprei|pedir|tenho|saldo(?:\s+de)?|valor(?:\s+de)?|pre[çc]o(?:\s+de)?|entre|ou|e|por|de)\s+(\d{1,3}(?:\.\d{3})*(?:,\d{1,2})?|\d{1,6}(?:[.,]\d{1,2})?)\b`,
    ].join('|'),
    'gi'
  );

  const mentions: MonetaryMention[] = [];
  for (const match of sanitized.matchAll(combinedRegex)) {
    const rawNum = match[1] ?? match[2] ?? match[3] ?? match[4];
    if (!rawNum) continue;

    const fullMatch = match[0];
    const matchIndex = match.index ?? 0;
    const numOffset = fullMatch.lastIndexOf(rawNum);
    const actualStart = matchIndex + Math.max(0, numOffset);
    const actualEnd = matchIndex + fullMatch.length;

    // Ignora valores explicitamente negativos (ex: "-50 reais", "-R$ 50", "R$ -50")
    const immediatePrefix = sanitized.slice(Math.max(0, actualStart - 4), actualStart);
    const beforeMatchPrefix = sanitized.slice(Math.max(0, matchIndex - 2), matchIndex);
    if (/-\s*$/.test(immediatePrefix) || /-\s*$/.test(beforeMatchPrefix)) {
      continue;
    }

    const cents = parseBRLTokenToCents(rawNum);
    if (cents === null) continue;

    const beforeWindow = sanitized.slice(Math.max(0, actualStart - 50), actualStart);
    const afterWindow = sanitized.slice(actualEnd, Math.min(sanitized.length, actualEnd + 40));

    const role = classifyMentionRole(beforeWindow, afterWindow, fullNormPrompt);
    mentions.push({
      amountCents: cents,
      rawText: fullMatch.trim(),
      role,
    });
  }

  return mentions;
}

export function interpretAssistantPrompt(prompt: string): PromptInterpretation {
  const trimmed = typeof prompt === 'string' ? prompt.trim() : '';
  const norm = trimmed.toLowerCase();
  const mentions = extractMonetaryMentions(trimmed);

  const balanceMentions = mentions.filter((m) => m.role === 'saldo');
  const operationalMentions = mentions.filter((m) => m.role !== 'saldo');
  const mentionedBalanceCents =
    balanceMentions.length > 0 ? balanceMentions[balanceMentions.length - 1].amountCents : undefined;

  const isComparisonQuestion =
    /(vale\s+mais|melhor|compensa|comparar|entre\s+.+\s+e\b|\bou\b)/i.test(norm);

  const isInformativeIntent =
    /(microgasto|resumo|onde.*gast|padr[aã]o|como funciona|o que [eé] teto|qual.*saldo|quanto.*tenho|quanto.*gastei|quanto posso gastar|saldo\s+dispon[ií]vel|teto\s+atual|tenho\s+na\s+reserva|saldo\s+da\s+reserva|qual.*ideal)/i.test(
      norm
    );

  const isSavingsIntent = /(guardar|guardei|poupar|poupei|reserva|aportar|aportei|economizar|economizei)/.test(norm);
  const isPurchaseIntent =
    /(pizza|delivery|lanche|roupa|compra|comprar|comprei|pedir|pedi|gastar|gastei|pagar|paguei|cinema|uber|caf[eé]|despesa)/.test(
      norm
    );

  // Caso A: Múltiplos valores operacionais na mesma pergunta -> nunca escolhe arbitrariamente
  if (operationalMentions.length > 1) {
    const allDistinctAmounts = operationalMentions.map((m) => m.amountCents);
    const hasMixedRoles =
      new Set(operationalMentions.map((m) => m.role)).size > 1 ||
      (isSavingsIntent && isPurchaseIntent);

    if (isComparisonQuestion && !hasMixedRoles) {
      return {
        kind: 'ambiguous_comparison',
        expectedAmountCents: null,
        expectedOperationKind: null,
        mentionedBalanceCents,
        candidateAmountsCents: allDistinctAmounts,
        mentions,
        clarificationReason:
          'Detectamos uma comparação entre dois ou mais valores. Informe qual único valor deseja simular.',
      };
    }

    return {
      kind: 'ambiguous_multiple',
      expectedAmountCents: null,
      expectedOperationKind: null,
      mentionedBalanceCents,
      candidateAmountsCents: allDistinctAmounts,
      mentions,
      clarificationReason:
        'Detectamos mais de um valor ou operação na mesma pergunta. Simule um valor por vez informando se é compra ou aporte.',
    };
  }

  // Caso B: Apenas 1 valor operacional claro (mesmo que o usuário também tenha citado um saldo antes!)
  if (operationalMentions.length === 1) {
    const target = operationalMentions[0];

    // Se cita ambos (ex: "gastar ou guardar R$ 100") sem definir intenção única
    if (
      target.role === 'neutro' &&
      isSavingsIntent &&
      isPurchaseIntent &&
      /(ou)/.test(norm)
    ) {
      return {
        kind: 'ambiguous_multiple',
        expectedAmountCents: null,
        expectedOperationKind: null,
        mentionedBalanceCents,
        candidateAmountsCents: [target.amountCents],
        mentions,
        clarificationReason:
          'Informe se esse valor representa uma despesa/compra ou um aporte na reserva.',
      };
    }

    const opKind: 'despesa' | 'reserva' =
      target.role === 'reserva'
        ? 'reserva'
        : target.role === 'despesa'
        ? 'despesa'
        : isSavingsIntent && !isPurchaseIntent
        ? 'reserva'
        : 'despesa';

    return {
      kind: 'single_simulation',
      expectedAmountCents: target.amountCents,
      expectedOperationKind: opKind,
      mentionedBalanceCents,
      candidateAmountsCents: [target.amountCents],
      mentions,
    };
  }

  // Caso C: Usuário mencionou apenas saldo ("Tenho R$ 500"), sem valor de operação
  if (balanceMentions.length > 0) {
    if ((isPurchaseIntent || isSavingsIntent) && !isInformativeIntent) {
      return {
        kind: 'missing_amount',
        expectedAmountCents: null,
        expectedOperationKind: null,
        mentionedBalanceCents,
        candidateAmountsCents: [],
        mentions,
        clarificationReason:
          'Você informou apenas o saldo disponível. Informe o valor específico da compra ou do aporte que deseja simular.',
      };
    }

    return {
      kind: 'saldo_only',
      expectedAmountCents: null,
      expectedOperationKind: null,
      mentionedBalanceCents,
      candidateAmountsCents: [],
      mentions,
    };
  }

  // Caso D: Pergunta informativa pura (sem intenção de compra/aporte com simulação)
  if (isInformativeIntent && !/(posso\s+comprar|posso\s+pedir|posso\s+gastar(?!\s+por\s+dia)|quanto\s+sobra\s+se)/.test(norm)) {
    return {
      kind: 'informative',
      expectedAmountCents: null,
      expectedOperationKind: null,
      candidateAmountsCents: [],
      mentions,
    };
  }

  // Caso E: Pergunta sem valor informado ("Posso pedir pizza?", "Quanto devo guardar?")
  if (isPurchaseIntent || isSavingsIntent) {
    return {
      kind: 'missing_amount',
      expectedAmountCents: null,
      expectedOperationKind: null,
      candidateAmountsCents: [],
      mentions,
    };
  }

  return {
    kind: 'informative',
    expectedAmountCents: null,
    expectedOperationKind: null,
    candidateAmountsCents: [],
    mentions,
  };
}

export function validateGeminiSimulationResponse(
  interpretation: PromptInterpretation,
  parsed: {
    simulationKind?: unknown;
    simulationAmountCents?: unknown;
  }
): GeminiSimulationValidation {
  const rawCents = parsed.simulationAmountCents;
  const rawKind = parsed.simulationKind;

  const hasValidNumericShape =
    typeof rawCents === 'number' && Number.isFinite(rawCents) && Number.isInteger(rawCents);

  if (rawCents !== undefined && !hasValidNumericShape) {
    return {
      validSimulation: false,
      rejectedDivergence: true,
      simulationKind: 'nenhum',
      simulationAmountCents: 0,
      rejectionReason: 'Valor de simulação retornado em formato inválido.',
    };
  }

  const simCents = typeof rawCents === 'number' ? rawCents : 0;

  if (simCents < 0 || simCents > MAX_SIMULATION_CENTS) {
    return {
      validSimulation: false,
      rejectedDivergence: true,
      simulationKind: 'nenhum',
      simulationAmountCents: 0,
      rejectionReason: 'Valor simulado fora dos limites permitidos.',
    };
  }

  // Quando o prompt NÃO autoriza simulação de valor único (sem valor, informativo, ambíguo, saldo apenas)
  if (interpretation.kind !== 'single_simulation' || interpretation.expectedAmountCents === null) {
    if (simCents > 0 || rawKind === 'despesa' || rawKind === 'reserva') {
      return {
        validSimulation: false,
        rejectedDivergence: true,
        simulationKind: 'nenhum',
        simulationAmountCents: 0,
        rejectionReason:
          interpretation.clarificationReason ??
          'Não há um valor único e explícito para simular sem ambiguidade.',
      };
    }

    return {
      validSimulation: false,
      rejectedDivergence: false,
      simulationKind: 'nenhum',
      simulationAmountCents: 0,
    };
  }

  // Prompt tem exatamente 1 valor operacional esperado
  if (simCents !== interpretation.expectedAmountCents) {
    return {
      validSimulation: false,
      rejectedDivergence: true,
      simulationKind: 'nenhum',
      simulationAmountCents: 0,
      rejectionReason: `Valor retornado (${simCents} centavos) diverge do valor informado pelo usuário (${interpretation.expectedAmountCents} centavos).`,
    };
  }

  if (rawKind !== 'despesa' && rawKind !== 'reserva') {
    return {
      validSimulation: false,
      rejectedDivergence: true,
      simulationKind: 'nenhum',
      simulationAmountCents: 0,
      rejectionReason: 'Tipo de simulação inválido ou não informado.',
    };
  }

  if (
    interpretation.expectedOperationKind &&
    rawKind !== interpretation.expectedOperationKind
  ) {
    return {
      validSimulation: false,
      rejectedDivergence: true,
      simulationKind: 'nenhum',
      simulationAmountCents: 0,
      rejectionReason: `Tipo de operação retornado ("${rawKind}") diverge da intenção informada ("${interpretation.expectedOperationKind}").`,
    };
  }

  return {
    validSimulation: true,
    rejectedDivergence: false,
    simulationKind: rawKind,
    simulationAmountCents: simCents,
  };
}
