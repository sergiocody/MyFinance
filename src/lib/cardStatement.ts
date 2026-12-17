/**
 * Credit card statement helpers.
 *
 * Some banks (e.g. Bankinter) only expose the checking account via PSD2, so a
 * credit card shows up as a single monthly debit ("RECIBO VISA CLASICA"). We
 * record that debit as a transfer checking → card account, and the individual
 * card purchases live in the card account (imported from the card statement).
 */

const CARD_PAYMENT_PATTERNS = [
  /\bRECIBO\s+(VISA|MASTERCARD|MASTER\s+CARD|AMEX|AMERICAN\s+EXPRESS|TARJETA)\b/,
  /\bLIQUIDACION\s+(DE\s+)?TARJETA\b/,
];

function normalize(value: string) {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase();
}

export function isCardPaymentDescription(description: string): boolean {
  const text = normalize(description);
  return CARD_PAYMENT_PATTERNS.some((pattern) => pattern.test(text));
}

export interface CardAccountCandidate {
  id: string;
  name: string;
  type: string;
  is_active: boolean;
  bank_name: string | null;
  parent_account_id: string | null;
}

/**
 * Picks the credit card account a card payment belongs to. Narrows candidates
 * from most to least specific (sub-account of the paying account, same bank,
 * any card) and uses name words to break ties. Returns null when ambiguous.
 */
export function findCardAccountForPayment(
  description: string,
  payingAccount: { id: string; bank_name: string | null },
  accounts: CardAccountCandidate[]
): CardAccountCandidate | null {
  const cards = accounts.filter(
    (account) => account.type === "credit_card" && account.is_active && account.id !== payingAccount.id
  );
  const bank = payingAccount.bank_name ? normalize(payingAccount.bank_name).trim() : "";
  const tiers = [
    cards.filter((card) => card.parent_account_id === payingAccount.id),
    bank ? cards.filter((card) => card.bank_name && normalize(card.bank_name).trim() === bank) : [],
    cards,
  ];
  const text = normalize(description);

  for (const tier of tiers) {
    if (tier.length === 0) continue;
    if (tier.length === 1) return tier[0];

    const scored = tier.map((card) => ({
      card,
      score: normalize(card.name)
        .split(/[^A-Z0-9]+/)
        .filter((word) => word.length > 3 && text.includes(word)).length,
    }));
    const best = Math.max(...scored.map((entry) => entry.score));
    const winners = scored.filter((entry) => entry.score === best);
    return best > 0 && winners.length === 1 ? winners[0].card : null;
  }

  return null;
}

// --- Reconciliation ---

export interface CardStatementTransaction {
  id: string;
  date: string;
  amount: number;
  type: "income" | "expense" | "transfer";
}

export interface CardReconciliation<T extends CardStatementTransaction> {
  matched: boolean;
  /** Inclusive start date (YYYY-MM-DD). */
  from: string;
  /** Inclusive end date (YYYY-MM-DD). */
  to: string;
  transactions: T[];
  total: number;
  /** payment amount - total of the period */
  difference: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function toDayNumber(date: string) {
  const [y, m, d] = date.slice(0, 10).split("-").map(Number);
  return Math.round(Date.UTC(y, m - 1, d) / DAY_MS);
}

function fromDayNumber(day: number) {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

function round2(value: number) {
  return Math.round(value * 100) / 100;
}

export function shiftDate(date: string, days: number) {
  return fromDayNumber(toDayNumber(date) + days);
}

// Expenses add to the bill, refunds (income) reduce it, payments are ignored.
function billedAmount(tx: CardStatementTransaction) {
  if (tx.type === "expense") return Number(tx.amount);
  if (tx.type === "income") return -Number(tx.amount);
  return 0;
}

/** How far back from the payment date the statement cut-off may be. */
export const MAX_CUTOFF_LAG_DAYS = 35;
const PERIOD_LENGTHS = [30, 31, 29, 28, 32, 33, 27];
export const RECONCILE_LOOKBACK_DAYS = MAX_CUTOFF_LAG_DAYS + Math.max(...PERIOD_LENGTHS);

/**
 * Finds the card purchases that add up to a card payment. The statement
 * cut-off is unknown, so we look for a ~1 month window ending up to
 * MAX_CUTOFF_LAG_DAYS before the payment whose total matches to the cent.
 * Falls back to the previous calendar month when nothing matches.
 */
export function reconcileCardPayment<T extends CardStatementTransaction>(
  payment: { date: string; amount: number },
  cardTransactions: T[]
): CardReconciliation<T> {
  const paymentDay = toDayNumber(payment.date);
  const target = round2(Number(payment.amount));
  const txs = cardTransactions
    .filter((tx) => billedAmount(tx) !== 0)
    .map((tx) => ({ tx, day: toDayNumber(tx.date) }))
    .sort((a, b) => a.day - b.day);

  const windowOf = (startDay: number, endDay: number) =>
    txs.filter(({ day }) => day >= startDay && day <= endDay).map(({ tx }) => tx);
  const totalOf = (items: T[]) => round2(items.reduce((sum, tx) => sum + billedAmount(tx), 0));

  for (let lag = 0; lag <= MAX_CUTOFF_LAG_DAYS; lag++) {
    const endDay = paymentDay - lag;
    for (const length of PERIOD_LENGTHS) {
      const startDay = endDay - length + 1;
      const items = windowOf(startDay, endDay);
      if (items.length === 0) continue;
      const total = totalOf(items);
      if (Math.abs(total - target) < 0.005) {
        return {
          matched: true,
          from: fromDayNumber(startDay),
          to: fromDayNumber(endDay),
          transactions: items,
          total,
          difference: 0,
        };
      }
    }
  }

  const [y, m] = payment.date.slice(0, 10).split("-").map(Number);
  const startDay = Math.round(Date.UTC(y, m - 2, 1) / DAY_MS);
  const endDay = Math.round(Date.UTC(y, m - 1, 1) / DAY_MS) - 1;
  const items = windowOf(startDay, endDay);
  const total = totalOf(items);

  return {
    matched: false,
    from: fromDayNumber(startDay),
    to: fromDayNumber(endDay),
    transactions: items,
    total,
    difference: round2(target - total),
  };
}
