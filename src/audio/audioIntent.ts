import { parseTimestamp } from "../util/time.js";

/** Órdenes de texto de Bemol 2.5 ("Bemol historial", "Bemol dormir 20"…). */
export type AudioIntent =
  | { type: "history"; page: number }
  | { type: "sleep"; action: "set"; ms: number }
  | { type: "sleep"; action: "endOfTrack" | "cancel" | "status" }
  | { type: "move"; from: number; to: number }
  | { type: "playnext"; query: string };

function fold(value: string): string {
  return value
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[.!¡¿?]+$/, "")
    .trim();
}

/** "2" junto a "minuto" son minutos; un número suelto en "dormir 20" también. */
function amount(raw: string, bareUnit: "s" | "min"): number | null {
  const text = raw.trim();
  const minutes = text.match(/^(?:el\s+)?minuto\s+(\d+(?:[.,]\d+)?)$/);
  if (minutes) return Math.round(Number(minutes[1]!.replace(",", ".")) * 60_000);
  const seconds = text.match(/^(?:el\s+)?segundo\s+(\d+)$/);
  if (seconds) return Number(seconds[1]) * 1000;
  if (bareUnit === "min" && /^\d+(?:[.,]\d+)?$/.test(text)) return Math.round(Number(text.replace(",", ".")) * 60_000);
  return parseTimestamp(text);
}

export function parseAudioIntent(raw: string): AudioIntent | null {
  const text = fold(raw);
  if (!text) return null;

  const history = text.match(/^(?:historial|history|que\s+(?:ha\s+)?sono|que\s+ha\s+sonado|ultimas\s+canciones)(?:\s+(\d+))?$/);
  if (history) return { type: "history", page: history[1] ? Number(history[1]) : 1 };

  if (/^(?:cancela(?:r)?|quita(?:r)?)\s+(?:el\s+)?(?:temporizador|dormir|sleep)$/.test(text)) {
    return { type: "sleep", action: "cancel" };
  }
  const sleep = text.match(/^(?:dormir|duermete|sleep|temporizador|apagate)(?:\s+(?:en|dentro\s+de))?(?:\s+(.+))?$/);
  if (sleep) {
    const arg = sleep[1]?.trim();
    if (!arg) return { type: "sleep", action: "status" };
    if (/^(?:cancela(?:r)?|off|no|quita(?:r)?|nada)$/.test(arg)) return { type: "sleep", action: "cancel" };
    if (/^(?:al\s+(?:terminar|acabar)|fin|end|despues\s+de\s+esta|cuando\s+(?:termine|acabe))(?:\s+(?:la\s+)?(?:cancion|tema|esta))?$/.test(arg)) {
      return { type: "sleep", action: "endOfTrack" };
    }
    const ms = amount(arg, "min");
    if (ms !== null && ms > 0) return { type: "sleep", action: "set", ms };
  }

  const move = text.match(/^(?:mueve|mover|move)\s+(?:la\s+)?(\d+)\s+(?:(?:a|al)\s+(?:la\s+)?(?:posicion\s+)?|->\s*|to\s+)?(\d+)$/);
  if (move) return { type: "move", from: Number(move[1]), to: Number(move[2]) };

  const next = raw
    .trim()
    .match(
      /^(?:playnext|play\s+next|pon(?:me|la|lo)?\s+(?:a\s+continuaci[oó]n|justo\s+despu[eé]s|despu[eé]s|(?:la\s+)?siguiente|next)|a\s+continuaci[oó]n)[:\s]+(.+)$/i,
    );
  if (next?.[1]?.trim()) return { type: "playnext", query: next[1].trim() };

  return null;
}
