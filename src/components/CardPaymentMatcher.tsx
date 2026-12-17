"use client";

import { useEffect, useState } from "react";
import { CheckCircle2, CreditCard } from "lucide-react";
import { Card } from "@/components/Card";
import { supabase } from "@/lib/supabase";
import { formatCurrency, formatDate } from "@/lib/utils";
import {
  findCardAccountForPayment,
  isCardPaymentDescription,
  reconcileCardPayment,
  RECONCILE_LOOKBACK_DAYS,
  shiftDate,
  type CardReconciliation,
  type CardStatementTransaction,
} from "@/lib/cardStatement";
import type { Account } from "@/lib/database.types";

type PaymentRow = {
  id: string;
  date: string;
  description: string | null;
  amount: number;
  account_id: string;
  accounts: { id: string; name: string; bank_name: string | null } | null;
};

type Candidate = PaymentRow & { reconciliation: CardReconciliation<CardStatementTransaction> };

interface CardPaymentMatcherProps {
  card: Account;
  accounts: Account[];
  /** Earliest purchase date of the imported statement (YYYY-MM-DD). */
  since: string;
}

/**
 * After importing a card statement, finds card payment debits (e.g. "RECIBO VISA")
 * still recorded as expenses in other accounts and converts the selected ones into
 * transfers to the card, so the individual purchases aren't counted twice.
 */
export function CardPaymentMatcher({ card, accounts, since }: CardPaymentMatcherProps) {
  const [state, setState] = useState<
    | { status: "loading" }
    | { status: "error"; message: string }
    | { status: "ready"; candidates: Candidate[] }
  >({ status: "loading" });
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ type: "success" | "error"; message: string } | null>(null);

  useEffect(() => {
    let cancelled = false;

    async function load() {
      const [payments, purchases] = await Promise.all([
        supabase
          .from("transactions")
          .select("id, date, description, amount, account_id, accounts:accounts!transactions_account_id_fkey(id, name, bank_name)")
          .neq("account_id", card.id)
          .eq("type", "expense")
          .eq("is_split", false)
          .is("parent_transaction_id", null)
          .gte("date", since)
          .or("description.ilike.%recibo%,description.ilike.%tarjeta%")
          .order("date", { ascending: false })
          .limit(100),
        supabase
          .from("transactions")
          .select("id, date, amount, type")
          .eq("account_id", card.id)
          .is("parent_transaction_id", null)
          .in("type", ["expense", "income"])
          .gte("date", shiftDate(since, -RECONCILE_LOOKBACK_DAYS)),
      ]);

      if (cancelled) return;
      const error = payments.error ?? purchases.error;
      if (error) {
        setState({ status: "error", message: error.message });
        return;
      }

      const cardPurchases = (purchases.data ?? []) as CardStatementTransaction[];
      const candidates = ((payments.data ?? []) as unknown as PaymentRow[])
        .filter((tx) => tx.description && isCardPaymentDescription(tx.description))
        .filter((tx) => {
          // Skip payments that clearly belong to a different card.
          const target = findCardAccountForPayment(
            tx.description ?? "",
            { id: tx.account_id, bank_name: tx.accounts?.bank_name ?? null },
            accounts
          );
          return !target || target.id === card.id;
        })
        .map((tx) => ({
          ...tx,
          reconciliation: reconcileCardPayment({ date: tx.date, amount: Number(tx.amount) }, cardPurchases),
        }));

      setState({ status: "ready", candidates });
      setSelected(new Set(candidates.filter((c) => c.reconciliation.matched).map((c) => c.id)));
    }

    void load();
    return () => {
      cancelled = true;
    };
  }, [card.id, accounts, since]);

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function convertSelected() {
    if (state.status !== "ready" || selected.size === 0) return;
    setSaving(true);
    setFeedback(null);

    const { data, error } = await supabase
      .from("transactions")
      .update({ type: "transfer", transfer_to_account_id: card.id, category_id: null })
      .in("id", [...selected])
      .eq("type", "expense")
      .select("id");

    setSaving(false);
    if (error) {
      setFeedback({
        type: "error",
        message: `The payments could not be linked (${error.message}). Try again.`,
      });
      return;
    }

    const linked = new Set((data ?? []).map((row) => row.id));
    setState({ status: "ready", candidates: state.candidates.filter((c) => !linked.has(c.id)) });
    setSelected(new Set());
    setFeedback({
      type: "success",
      message: `${linked.size} payment${linked.size === 1 ? "" : "s"} converted to transfer${linked.size === 1 ? "" : "s"} to ${card.name}.`,
    });
  }

  return (
    <Card>
      <div className="flex items-start gap-3">
        <CreditCard size={20} aria-hidden className="mt-0.5 flex-none text-[var(--color-tertiary)]" />
        <div className="min-w-0">
          <h2 className="section-title">Link card payments</h2>
          <p className="mt-1 text-sm text-[var(--color-secondary)]">
            Charges in your other accounts that look like payments of {card.name}. Selected ones become
            transfers to {card.name}, so these purchases aren&apos;t counted twice.
          </p>
        </div>
      </div>

      <div className="mt-4 space-y-3">
        {state.status === "loading" && (
          <p role="status" className="text-sm text-[var(--color-secondary)]">
            Looking for card payments…
          </p>
        )}

        {state.status === "error" && (
          <p className="text-sm text-[var(--color-danger)]">
            Card payments could not be loaded ({state.message}). Reload the page to try again.
          </p>
        )}

        {state.status === "ready" && state.candidates.length === 0 && !feedback && (
          <p className="text-sm text-[var(--color-secondary)]">
            No card payments recorded as expenses since {formatDate(since)}.
          </p>
        )}

        {state.status === "ready" && state.candidates.length > 0 && (
          <ul className="divide-y divide-[var(--color-border)] rounded-md border border-[var(--color-border)]">
            {state.candidates.map((candidate) => {
              const { reconciliation } = candidate;
              const inputId = `card-payment-${candidate.id}`;
              return (
                <li key={candidate.id}>
                  <label
                    htmlFor={inputId}
                    className="flex cursor-pointer items-start gap-3 px-3 py-3 hover:bg-[rgba(26,28,30,0.03)]"
                  >
                    <input
                      id={inputId}
                      type="checkbox"
                      checked={selected.has(candidate.id)}
                      onChange={() => toggle(candidate.id)}
                      className="mt-1"
                    />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium text-[var(--color-primary)]" title={candidate.description ?? undefined}>
                        {candidate.description}
                      </p>
                      <p className="text-xs text-[var(--color-secondary)]">
                        {formatDate(candidate.date)} · {candidate.accounts?.name ?? "—"}
                      </p>
                      <span
                        className={`chip mt-1 ${reconciliation.matched ? "chip-success" : "chip-warning"}`}
                      >
                        {reconciliation.matched
                          ? `Matches ${reconciliation.transactions.length} purchase${reconciliation.transactions.length === 1 ? "" : "s"} (${formatDate(reconciliation.from)} – ${formatDate(reconciliation.to)})`
                          : reconciliation.transactions.length === 0
                            ? "No imported purchases for this period"
                            : `Differs by ${formatCurrency(Math.abs(reconciliation.difference), card.currency)} from imported purchases`}
                      </span>
                    </div>
                    <span className="flex-none text-sm font-semibold tabular-nums text-[var(--color-primary)]">
                      {formatCurrency(Number(candidate.amount), card.currency)}
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
        )}

        {feedback && (
          <p
            role="status"
            className={`flex items-center gap-2 text-sm ${
              feedback.type === "success" ? "text-[var(--color-success)]" : "text-[var(--color-danger)]"
            }`}
          >
            {feedback.type === "success" && <CheckCircle2 size={16} aria-hidden />}
            {feedback.message}
          </p>
        )}

        {state.status === "ready" && state.candidates.length > 0 && (
          <button
            type="button"
            onClick={() => void convertSelected()}
            disabled={saving || selected.size === 0}
            className="btn btn-primary w-full sm:w-auto"
          >
            {saving
              ? "Linking…"
              : `Convert ${selected.size} to transfer${selected.size === 1 ? "" : "s"}`}
          </button>
        )}
      </div>
    </Card>
  );
}
