import { BOT_BRAND_NAMES } from "@/components/BotBrand";

import { useEffect, useState, type ReactNode } from "react";
import { StrategyCard } from "@/components/StrategyCard";
import { Seg, num } from "@/components/form-bits";
import { limitMoney, overLimit } from "@/lib/position-limits";

/** Owner 2026-12-11: «По паттернам» — a trade size of its own for every chosen pattern (one way for all). */
export type Allocation = { mode: "percent" | "amount"; value: number };
export type PatternSizing = {
  saved: Partial<Record<string, Allocation>>;
  /** The account's general size: the starting value of a pattern without its own. */
  general: Allocation;
  asset: string;
  equity: number | null;
  leverage: number;
};

export type StrategyChoices = {
  strategies: { id: string; label: string }[];
  exits: { id: string; label: string }[];
  patterns: { id: string; label: string }[];
};
export type StrategyValue = { strategy: string | null; patternExit: string | null; patterns: string[] };

export const STRATEGY_DESCRIPTIONS: Record<string, string> = {
  follow_cab: `Бот делает всё, как ${BOT_BRAND_NAMES.cab}: стоп, перенос стопа в безубыток, трейлинг и закрытие — по правилам ${BOT_BRAND_NAMES.cab} для каждого паттерна. Своих правил у бота нет.`,
  take5: `Вся позиция закрывается, когда цена прошла +5% от входа. Стоп и закрытие до этого — как в ${BOT_BRAND_NAMES.cab}.`,
  take8: `Вся позиция закрывается, когда цена прошла +8% от входа. Стоп и закрытие до этого — как в ${BOT_BRAND_NAMES.cab}.`,
  take10: `Вся позиция закрывается, когда цена прошла +10% от входа. Стоп и закрытие до этого — как в ${BOT_BRAND_NAMES.cab}.`,
  patterns: "Торгуются только выбранные паттерны (от 1 до 4, каждому — своя сумма), выход — на выбор.",
};

/**
 * Strategy picker shared by the subscriber cabinet and the owner's cabinet (results page: read-only).
 * Strategies 1-4 save on click; "По паттернам" saves after choosing 1-4
 * patterns and an exit. Bitcoin is set on the same page, in its own card.
 */
export function StrategyPicker({ value, choices, disabled, pending, onSave, extra, readOnly, sizing, generalSize }: {
  value: StrategyValue;
  choices: StrategyChoices;
  disabled?: boolean;
  pending?: boolean;
  onSave: (choice: { strategy: string; patternExit?: string; patterns?: string[]; patternSizes?: Record<string, Allocation> }) => void;
  /** Sizes per pattern inside «По паттернам» (owner 2026-12-11). */
  sizing?: PatternSizing;
  /** The general trade size, shown under the strategies when «По паттернам» is not chosen. */
  generalSize?: ReactNode;
  /** Results shown inside a strategy card (owner's page). */
  extra?: (id: string) => ReactNode;
  /** Results page: cards only show; choosing is in «Мой кабинет». */
  readOnly?: boolean;
}) {
  const [draft, setDraft] = useState<string | null>(value.strategy);
  const [patterns, setPatterns] = useState<string[]>(value.patterns);
  const [exit, setExit] = useState<string | null>(value.patternExit);
  useEffect(() => {
    setDraft(value.strategy); setPatterns(value.patterns); setExit(value.patternExit);
  }, [value.strategy, value.patternExit, value.patterns.join(",")]);
  const initialMode = (): "percent" | "amount" =>
    Object.values(sizing?.saved ?? {}).find(Boolean)?.mode ?? sizing?.general.mode ?? "percent";
  const [sizeMode, setSizeMode] = useState<"percent" | "amount">(initialMode);
  const startValue = (p: string, mode: "percent" | "amount") => {
    const own = sizing?.saved[p];
    if (own && own.mode === mode) return own.value;
    if (sizing && sizing.general.mode === mode) return sizing.general.value;
    return mode === "percent" ? 1 : 10;
  };
  const [sizes, setSizes] = useState<Record<string, number>>({});
  const sizeOf = (p: string) => sizes[p] ?? startValue(p, sizeMode);
  const savedSizesKey = JSON.stringify(sizing?.saved ?? {});
  useEffect(() => { setSizeMode(initialMode()); setSizes({}); }, [savedSizesKey]);
  const marginOfP = (p: string) => sizeMode === "amount" ? sizeOf(p) : sizing?.equity != null ? (sizing.equity * sizeOf(p)) / 100 : null;
  const sizeValid = (v: number) => sizeMode === "percent" ? v >= 0.1 && v <= 100 : v >= 1;
  const overP = (p: string) => sizing ? overLimit("cab", marginOfP(p), sizing.leverage) : null;
  const sizesValid = !sizing || patterns.every((p) => sizeValid(sizeOf(p)) && !overP(p));
  const sizesChanged = Boolean(sizing) && patterns.some((p) => {
    const own = sizing!.saved[p];
    return !own || own.mode !== sizeMode || own.value !== sizeOf(p);
  });
  const lock = disabled || pending;
  const togglePattern = (id: string) =>
    setPatterns((list) => list.includes(id) ? list.filter((p) => p !== id)
      : list.length >= 3 ? list : [...list, id]);
  const patternsValid = patterns.length >= 1 && patterns.length <= choices.patterns.length && Boolean(exit) && sizesValid;
  const patternsChanged = value.strategy !== "patterns" || exit !== value.patternExit ||
    [...patterns].sort().join(",") !== [...value.patterns].sort().join(",") || sizesChanged;
  return (
    <div className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-2">
        {choices.strategies.map((s, index) => (
          <StrategyCard key={s.id} index={index + 1} label={s.label} description={STRATEGY_DESCRIPTIONS[s.id]}
            saved={value.strategy === s.id} active={draft === s.id} disabled={lock} readOnly={readOnly}
            onClick={() => { setDraft(s.id); if (s.id !== "patterns" && value.strategy !== s.id) onSave({ strategy: s.id }); }}>
            {extra?.(s.id)}
          </StrategyCard>
        ))}
      </div>
      {draft !== "patterns" && !readOnly && generalSize}
      {draft === "patterns" && !readOnly && (
        <div className="border border-border p-4 space-y-3" data-testid="strategy-patterns">
          <div>
            <p className="text-sm font-semibold">Паттерны (от 1 до 4)</p>
            <div className="mt-2 flex flex-wrap gap-2">
              {choices.patterns.map((p) => {
                const on = patterns.includes(p.id);
                return (
                  <button key={p.id} type="button" disabled={lock}
                    onClick={() => togglePattern(p.id)}
                    className={`border px-3 py-2 text-xs font-semibold disabled:opacity-50 ${
                      on ? "border-primary bg-primary/10 text-primary" : "border-border"}`}>
                    {on ? "✓ " : ""}{p.label}
                  </button>
                );
              })}
            </div>
          </div>
          {sizing && patterns.length > 0 && (
            <div className="space-y-2" data-testid="pattern-sizes">
              <p className="text-sm font-semibold">Размер сделки по каждому паттерну</p>
              <Seg value={sizeMode} disabled={lock} onChange={(m) => { setSizeMode(m); setSizes({}); }}
                options={[["percent", "% от баланса"], ["amount", "Сумма"]]} />
              <div className="grid gap-2">
                {patterns.map((p) => {
                  const label = choices.patterns.find((x) => x.id === p)?.label ?? p;
                  const v = sizeOf(p);
                  const margin = marginOfP(p);
                  const over = overP(p);
                  return (
                    <div key={p} className="space-y-1 border border-border p-2">
                      <label className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <span className="font-semibold">{label}</span>
                        <span className="flex items-center border border-border">
                          <input type="number" min={0} step={sizeMode === "percent" ? 0.1 : 1} value={Number.isFinite(v) ? v : ""} disabled={lock}
                            onChange={(e) => setSizes((s) => ({ ...s, [p]: Number(e.target.value) }))}
                            className="min-h-10 w-24 bg-transparent px-2 text-sm tabular outline-none" aria-label={`Размер ${label}`} />
                          <span className="px-2 text-xs text-muted-foreground">{sizeMode === "percent" ? "%" : sizing.asset}</span>
                        </span>
                      </label>
                      <p className="text-xs text-muted-foreground">
                        Маржа ≈ {margin !== null ? `${num(margin)} ${sizing.asset}` : "— (по балансу при входе)"}
                        {margin !== null ? ` · позиция ≈ ${num(margin * sizing.leverage)} ${sizing.asset}` : ""} · плечо {sizing.leverage}x
                      </p>
                      {!sizeValid(v) && <p className="text-xs text-destructive">Процент от 0.1 до 100, сумма от 1</p>}
                      {over && <p className="text-xs font-bold text-destructive" role="alert">
                        Позиция ≈ {limitMoney(over.position)} {sizing.asset} — больше лимита {limitMoney(over.limit)} {sizing.asset}. Уменьшите размер.
                      </p>}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
          <div>
            <p className="text-sm font-semibold">Выход</p>
            <div className="mt-2 flex flex-wrap gap-2">
              {choices.exits.map((e) => (
                <button key={e.id} type="button" disabled={lock} onClick={() => setExit(e.id)}
                  className={`border px-3 py-2 text-xs font-semibold ${
                    exit === e.id ? "border-primary bg-primary/10 text-primary" : "border-border"}`}>
                  {e.label}
                </button>
              ))}
            </div>
          </div>
          <button type="button" disabled={lock || !patternsValid || !patternsChanged}
            onClick={() => onSave({ strategy: "patterns", patternExit: exit!, patterns,
              ...(sizing ? { patternSizes: Object.fromEntries(patterns.map((p) => [p, { mode: sizeMode, value: sizeOf(p) }])) } : {}) })}
            className="h-10 border border-primary bg-primary px-4 text-sm font-bold text-primary-foreground disabled:opacity-50">
            Сохранить
          </button>
        </div>
      )}
    </div>
  );
}
