import type { Song } from "../audio/musicPlayer.js";
import {
  deletePlays,
  insertPlays,
  optedInAmong,
  playsFor,
  purgePlaysBefore,
  setWrappedOptIn,
  wrappedOptInSince,
  type PlayRecord,
} from "../db/socialStore.js";
import { normalizeArtist, songArtist } from "./socialText.js";

/**
 * Wrapped: resumen de lo que has escuchado. Solo se registra a quien lo activa
 * con `/wrapped activar`, y se borra entero con `/wrapped borrar`.
 */

export const WRAPPED = {
  /** Escuchas más cortas no cuentan (saltos rápidos, fallos). */
  minListenMs: 30_000,
  /** O al menos esta fracción de la canción, si dura menos de un minuto. */
  minListenRatio: 0.5,
  /** Las escuchas más antiguas se borran solas. */
  retentionDays: 400,
};

const DAY_MS = 24 * 60 * 60_000;

export function enableWrapped(userId: string, now = Date.now()): { alreadyOn: boolean } {
  const alreadyOn = wrappedOptInSince(userId) !== null;
  setWrappedOptIn(userId, true, now);
  return { alreadyOn };
}

/** Deja de registrar; con `deleteData` también borra lo ya guardado. */
export function disableWrapped(userId: string, options: { deleteData?: boolean } = {}): { wasOn: boolean; deleted: number } {
  const wasOn = wrappedOptInSince(userId) !== null;
  setWrappedOptIn(userId, false, 0);
  const deleted = options.deleteData ? deletePlays(userId) : 0;
  return { wasOn, deleted };
}

/** Borra el historial de Wrapped y desactiva el registro. */
export function deleteWrapped(userId: string): number {
  setWrappedOptIn(userId, false, 0);
  return deletePlays(userId);
}

export function isWrappedOn(userId: string): boolean {
  return wrappedOptInSince(userId) !== null;
}

export function listenCounts(song: Pick<Song, "kind" | "durationMs">, playedMs: number): boolean {
  if (song.kind === "stream") return false;
  if (playedMs >= WRAPPED.minListenMs) return true;
  return song.durationMs > 0 && song.durationMs < 2 * WRAPPED.minListenMs && playedMs >= song.durationMs * WRAPPED.minListenRatio;
}

/**
 * Registra una escucha para cada oyente del canal que tenga Wrapped activado.
 * Devuelve a cuántas personas se les apuntó.
 */
export function recordListen(input: {
  guildId: string;
  song: Pick<Song, "id" | "title" | "author" | "url" | "durationMs" | "kind">;
  playedMs: number;
  listenerIds: string[];
  now?: number;
}): number {
  if (!listenCounts(input.song, input.playedMs)) return 0;
  const opted = optedInAmong([...new Set(input.listenerIds)].filter(Boolean));
  if (!opted.size) return 0;
  const now = input.now ?? Date.now();
  const listenedMs = input.song.durationMs > 0 ? Math.min(input.playedMs, input.song.durationMs) : input.playedMs;
  insertPlays(
    [...opted].map((userId) => ({
      userId,
      guildId: input.guildId,
      songId: input.song.id,
      title: input.song.title.slice(0, 200),
      author: input.song.author.slice(0, 100),
      url: input.song.url,
      durationMs: input.song.durationMs,
      listenedMs,
      playedAt: now,
    })),
  );
  return opted.size;
}

export function purgeOldPlays(now = Date.now()): number {
  return purgePlaysBefore(now - WRAPPED.retentionDays * DAY_MS);
}

export type WrappedPeriod = "semana" | "mes" | "año" | "todo";

export function periodRange(period: WrappedPeriod, now = Date.now()): { since: number; label: string } {
  switch (period) {
    case "semana":
      return { since: now - 7 * DAY_MS, label: "los últimos 7 días" };
    case "mes":
      return { since: now - 30 * DAY_MS, label: "los últimos 30 días" };
    case "año": {
      const year = new Date(now).getFullYear();
      return { since: new Date(year, 0, 1).getTime(), label: `${year}` };
    }
    default:
      return { since: 0, label: "todo tu historial" };
  }
}

export type WrappedSummary = {
  label: string;
  plays: number;
  listenedMs: number;
  distinctSongs: number;
  distinctArtists: number;
  topSongs: { title: string; author: string; url: string; plays: number }[];
  topArtists: { name: string; plays: number; listenedMs: number }[];
  /** Hora del día (0-23) con más escuchas, en la zona horaria del servidor. */
  topHour: number | null;
  /** Día de la semana (0 = domingo) con más escuchas. */
  topWeekday: number | null;
  longestStreakDays: number;
  firstPlayAt: number | null;
  personality: string;
};

const WEEKDAYS = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
export const weekdayName = (day: number): string => WEEKDAYS[day] ?? "?";

function topOf(counts: Map<number, number>): number | null {
  let best: number | null = null;
  for (const [key, value] of counts) if (best === null || value > counts.get(best)!) best = key;
  return best;
}

function dayIndex(timestamp: number): number {
  const date = new Date(timestamp);
  return Math.floor(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY_MS);
}

export function buildWrapped(plays: PlayRecord[], label: string, top = 5): WrappedSummary {
  const songs = new Map<string, { title: string; author: string; url: string; plays: number }>();
  const artists = new Map<string, { name: string; plays: number; listenedMs: number }>();
  const hours = new Map<number, number>();
  const weekdays = new Map<number, number>();
  const days = new Set<number>();
  let listenedMs = 0;

  for (const play of plays) {
    listenedMs += play.listenedMs;
    const song = songs.get(play.songId) ?? { title: play.title, author: play.author, url: play.url, plays: 0 };
    song.plays++;
    songs.set(play.songId, song);
    const artistName = songArtist(play);
    const key = normalizeArtist(artistName) || artistName;
    const artist = artists.get(key) ?? { name: artistName, plays: 0, listenedMs: 0 };
    artist.plays++;
    artist.listenedMs += play.listenedMs;
    artists.set(key, artist);
    const date = new Date(play.playedAt);
    hours.set(date.getHours(), (hours.get(date.getHours()) ?? 0) + 1);
    weekdays.set(date.getDay(), (weekdays.get(date.getDay()) ?? 0) + 1);
    days.add(dayIndex(play.playedAt));
  }

  const sortedDays = [...days].sort((a, b) => a - b);
  let longest = 0;
  let run = 0;
  sortedDays.forEach((day, i) => {
    run = i > 0 && day - sortedDays[i - 1]! === 1 ? run + 1 : 1;
    longest = Math.max(longest, run);
  });

  const topSongs = [...songs.values()].sort((a, b) => b.plays - a.plays).slice(0, top);
  const topArtists = [...artists.values()].sort((a, b) => b.plays - a.plays || b.listenedMs - a.listenedMs).slice(0, top);
  const topHour = topOf(hours);
  const summary: WrappedSummary = {
    label,
    plays: plays.length,
    listenedMs,
    distinctSongs: songs.size,
    distinctArtists: artists.size,
    topSongs,
    topArtists,
    topHour,
    topWeekday: topOf(weekdays),
    longestStreakDays: longest,
    firstPlayAt: plays[0]?.playedAt ?? null,
    personality: "",
  };
  summary.personality = personalityOf(summary);
  return summary;
}

function personalityOf(summary: WrappedSummary): string {
  if (!summary.plays) return "🌱 Recién llegado/a";
  const topShare = (summary.topSongs[0]?.plays ?? 0) / summary.plays;
  if (summary.plays >= 10 && topShare >= 0.25) return "🔁 Fiel a su himno";
  if (summary.topHour !== null && summary.topHour < 6) return "🌙 Noctámbulo/a";
  if (summary.plays >= 10 && summary.distinctSongs / summary.plays >= 0.85) return "🧭 Explorador/a";
  if (summary.distinctArtists >= 15) return "🎨 Ecléctico/a";
  return "🎧 Melómano/a";
}

export function wrappedFor(userId: string, period: WrappedPeriod = "año", now = Date.now()): WrappedSummary {
  const { since, label } = periodRange(period, now);
  return buildWrapped(playsFor(userId, since, now + 1), label);
}

/** Todo lo guardado de Wrapped, para entregárselo a su dueño (derecho de acceso). */
export function exportWrapped(userId: string): { userId: string; optedInAt: number | null; plays: PlayRecord[] } {
  return { userId, optedInAt: wrappedOptInSince(userId), plays: playsFor(userId) };
}

/** Artistas más escuchados (para perfiles y compatibilidad); vacío si no tiene Wrapped. */
export function topArtistsOf(userId: string, limit = 10): string[] {
  if (!isWrappedOn(userId)) return [];
  return wrappedFor(userId, "todo").topArtists.slice(0, limit).map((artist) => artist.name);
}
