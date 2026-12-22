// How and where each «as the bot» strategy takes profit (owner 2026-12-22). The numbers come from the latest signal of
// each source, so a rule change there shows up here with its next signal.
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/subscriber-api";
import { BOT_BRAND_NAMES } from "@/components/BotBrand";

type Line = { title: string; lines: string[]; at: string };
type Rules = { cab: Line[]; cabFollow: string; cabReal: string[]; sourceHow: string; nihilist: Line | null; btc: Line | null };

const d8 = (v: string) => new Date(v).toLocaleString("ru-RU", { timeZone: "Asia/Dubai", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

function Block({ l }: { l: Line }) {
  return (
    <div className="space-y-1">
      <p className="font-bold">{l.title} <span className="text-[11px] font-normal text-muted-foreground">· по сигналу от {d8(l.at)}</span></p>
      <ul className="list-disc space-y-0.5 pl-4">{l.lines.map((x, i) => <li key={i}>{x}</li>)}</ul>
    </div>
  );
}

export function ExitRules({ source, path }: { source: "cab" | "nihilist" | "btc"; path: string }) {
  const q = useQuery({ queryKey: ["exit-rules", path], queryFn: () => api<Rules>(path), staleTime: 300_000 });
  const name = source === "cab" ? BOT_BRAND_NAMES.cab : source === "nihilist" ? BOT_BRAND_NAMES.nihilist : BOT_BRAND_NAMES.btc;
  const r = q.data;
  const one = source === "nihilist" ? r?.nihilist : source === "btc" ? r?.btc : null;
  return (
    <details className="border border-border bg-card p-3 text-xs" data-testid={`exit-rules-${source}`}>
      <summary className="cursor-pointer font-bold">Как и где фиксирует стратегия «как {name}»</summary>
      <div className="mt-2 space-y-3">
        {q.isLoading ? <p className="text-muted-foreground">Загрузка…</p> : q.error ? <p className="text-destructive">Не удалось загрузить правила.</p> : !r ? null : source === "cab" ? (
          <>
            {r.cab.length ? r.cab.map((l) => <Block key={l.title} l={l} />) : <p className="text-muted-foreground">{name} ещё не присылал сигналов за 90 дней.</p>}
            <p><b>Где:</b> {r.cabFollow}</p>
            <div className="border-t border-border pt-2">{r.cabReal.map((x, i) => <p key={i}>{x}</p>)}</div>
          </>
        ) : one ? (
          <>
            <Block l={one} />
            <p><b>Где:</b> {r.sourceHow}</p>
          </>
        ) : <p className="text-muted-foreground">{name} ещё не присылал сигналов за 90 дней.</p>}
        <p className="text-[11px] text-muted-foreground">Цифры берутся из последнего сигнала бота: если он поменяет правила, здесь это появится с его следующим сигналом.</p>
      </div>
    </details>
  );
}
