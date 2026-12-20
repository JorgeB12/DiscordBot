export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "--:--";
  const total = Math.floor(ms / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

/** Duración "humana" para textos: 1 h 05 min, 4 min, 45 s. */
export function formatDurationWords(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0 s";
  const total = Math.round(ms / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours} h ${String(minutes).padStart(2, "0")} min`;
  if (minutes > 0) return `${minutes} min`;
  return `${seconds} s`;
}

/** La posición permanece en texto nativo para no volver a subir la portada. */
export function progressBar(positionMs: number, durationMs: number, size = 12): string {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return "Duración desconocida";
  const position = Number.isFinite(positionMs) ? Math.min(durationMs, Math.max(0, positionMs)) : 0;
  const filled = Math.round(position / durationMs * size);
  return `\`${position ? formatDuration(position) : "0:00"} ${"━".repeat(filled)}●${"─".repeat(size - filled)} ${formatDuration(durationMs)}\``;
}

/** "1:23", "01:02:03", "90", "1m30s", "2 min" → milisegundos (null si no se entiende). */
export function parseTimestamp(raw: string): number | null {
  const text = raw.trim().toLowerCase().replace(",", ".");
  if (!text) return null;

  const clock = text.match(/^(\d{1,3})(?::(\d{1,2}))(?::(\d{1,2}))?$/);
  if (clock) {
    const parts = [clock[1], clock[2], clock[3]].filter((part): part is string => part !== undefined).map(Number);
    if (parts.slice(1).some((part) => part >= 60)) return null;
    const seconds = parts.length === 3 ? parts[0]! * 3600 + parts[1]! * 60 + parts[2]! : parts[0]! * 60 + parts[1]!;
    return seconds * 1000;
  }

  if (/^\d+(?:\.\d+)?$/.test(text)) return Math.round(Number(text) * 1000);

  const units = /(\d+(?:\.\d+)?)\s*(horas?|h|minutos?|mins?|m|segundos?|segs?|s)(?![a-z])/g;
  let total = 0;
  let consumed = "";
  for (const match of text.matchAll(units)) {
    const value = Number(match[1]);
    const unit = match[2]!;
    total += unit.startsWith("h") ? value * 3_600_000 : unit.startsWith("m") ? value * 60_000 : value * 1000;
    consumed += match[0];
  }
  if (!consumed) return null;
  if (text.replace(/\s+/g, "") !== consumed.replace(/\s+/g, "")) return null;
  return Math.round(total);
}
