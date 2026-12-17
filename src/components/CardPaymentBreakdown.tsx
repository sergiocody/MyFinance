"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { AlertTriangle, CheckCircle2 } from "lucide-react";
import { supabase } from "@/lib/supabase";
import { formatCurrency, formatDate } from "@/lib/utils";
import {
  reconcileCardPayment,
  RECONCILE_LOOKBACK_DAYS,
  shiftDate,
  type CardReconciliation,
} from "@/lib/cardStatement";
import type { Account } from "@/lib/database.types";

type CardTx = {
  id: string;
  date: string;
  description: string | null;
  amount: number;
  type: "income" | "expense" | "transfer";
  categories: { name: string; color: string } | null;
};

interface CardPaymentBreakdownProps {
  payment: { id: string; date: string; amount: number };
  card: Pick<Account, "id" | "name" | "currency">;
}

export function isCardPayment(tx: {
  type: string;
  destination_account?: Pick<Account, "type"> | null;
}) {
  return tx.type === "transfer" && tx.destination_account?.type === "credit_card";
}

export function CardPaymentBreakdown({ payment, card }: CardPaymentBreakdownProps) {
  const [state, setState] = useState<
    | { status: "loading" }
    | { status: "error"; message: string }
    | { status: "ready"; result: CardReconciliation<CardTx> }
  >({ status: "loading" });

  useEffect(() => {
    let cancelled = false;

    async function load() {
      const { data, error } = await supabase
        .from("transactions")
        .select("id, date, description, amount, type, categories(name, color)")
        .eq("account_id", card.id)
        .is("parent_transaction_id", null)
        .in("type", ["expense", "income"])
        .gte("date", shiftDate(payment.date, -RECONCILE_LOOKBACK_DAYS))
        .lte("date", payment.date.slice(0, 10))
        .order("date", { ascending: true });

      if (cancelled) return;
      if (error) {
        setState({ status: "error", message: error.message });
        return;
      }
      setState({
        status: "ready",
        result: reconcileCardPayment(payment, (data ?? []) as unknown as CardTx[]),
      });
    }

    void load();
    return () => {
      cancelled = true;
    };
  }, [payment, card.id]);

  if (state.status === "loading") {
    return (
      <p role="status" className="text-xs text-[var(--color-secondary)]">
        Loading card purchases…
      </p>
    );
  }

  if (state.status === "error") {
    return (
      <p className="text-xs text-[var(--color-danger)]">
        Card purchases could not be loaded ({state.message}).
      </p>
    );
  }

  const { result } = state;
  const period = `${formatDate(result.from)} – ${formatDate(result.to)}`;
  const listHref = `/transactions?account=${card.id}&from=${result.from}&to=${result.to}`;

  return (
    <div className="space-y-2 text-xs">
      {result.matched ? (
        <p className="flex items-center gap-2 text-[var(--color-success)]">
          <CheckCircle2 size={14} aria-hidden className="flex-none" />
          <span>
            Matches {result.transactions.length} purchase{result.transactions.length === 1 ? "" : "s"} on{" "}
            {card.name} ({period})
          </span>
        </p>
      ) : (
        <p className="flex items-start gap-2 text-[var(--color-warning)]">
          <AlertTriangle size={14} aria-hidden className="mt-px flex-none" />
          <span>
            {result.transactions.length === 0
              ? `No purchases found on ${card.name} for ${period}. Import the card statement to see the breakdown.`
              : `Doesn't match: purchases on ${card.name} for ${period} add up to ${formatCurrency(result.total, card.currency)} (${formatCurrency(Math.abs(result.difference), card.currency)} ${result.difference > 0 ? "missing" : "extra"}).`}
          </span>
        </p>
      )}

      {result.transactions.length > 0 && (
        <ul className="divide-y divide-[var(--color-border)] border-t border-[var(--color-border)]">
          {result.transactions.map((tx) => (
            <li key={tx.id} className="flex items-center justify-between gap-3 py-1.5">
              <div className="flex min-w-0 items-center gap-2">
                <span className="flex-none tabular-nums text-[var(--color-secondary)]">{formatDate(tx.date)}</span>
                <span className="truncate text-[var(--color-primary)]" title={tx.description ?? undefined}>
                  {tx.description || "—"}
                </span>
                {tx.categories && (
                  <span
                    className="chip hidden flex-none sm:inline-flex"
                    style={{ backgroundColor: tx.categories.color + "20", color: tx.categories.color }}
                  >
                    {tx.categories.name}
                  </span>
                )}
              </div>
              <span className="flex-none font-medium tabular-nums text-[var(--color-primary)]">
                {tx.type === "income" ? "-" : ""}
                {formatCurrency(Number(tx.amount), card.currency)}
              </span>
            </li>
          ))}
          <li className="flex items-center justify-between gap-3 py-1.5 font-semibold text-[var(--color-primary)]">
            <span>Total</span>
            <span className="tabular-nums">{formatCurrency(result.total, card.currency)}</span>
          </li>
        </ul>
      )}

      <Link href={listHref} className="inline-block font-medium text-[var(--color-tertiary)] underline-offset-2 hover:underline">
        Open in transactions
      </Link>
    </div>
  );
}
