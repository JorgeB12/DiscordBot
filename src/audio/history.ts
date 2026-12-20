import type { Song } from "./musicPlayer.js";
import { isAutoplaySong, normalizeTitle, primaryArtist, songKey } from "./queueTools.js";

export type HistoryEntry = {
  song: Song;
  /** Cuándo terminó (ms epoch). */
  endedAt: number;
  /** Cuánto llegó a sonar. */
  playedMs: number;
  /** Alguien la saltó a propósito (no cuenta /stop ni "anterior"). */
  skipped: boolean;
  /** La puso el autoplay. */
  autoplay: boolean;
};

export const HISTORY_LIMIT = 200;
/** Una canción saltada antes de esto cuenta como "no gustó" para el autoplay. */
export const DISLIKE_MS = 30_000;

/**
 * Historial por servidor, en memoria del proceso: sobrevive a que Bemol salga
 * y vuelva al canal, pero no a un reinicio.
 */
export class PlayHistory {
  private readonly entries: HistoryEntry[] = [];

  constructor(private readonly limit = HISTORY_LIMIT) {}

  record(song: Song, info: { playedMs: number; skipped: boolean; endedAt?: number }): HistoryEntry {
    const entry: HistoryEntry = {
      song,
      endedAt: info.endedAt ?? Date.now(),
      playedMs: Math.max(0, Math.round(info.playedMs)),
      skipped: info.skipped,
      autoplay: isAutoplaySong(song),
    };
    this.entries.push(entry);
    if (this.entries.length > this.limit) this.entries.splice(0, this.entries.length - this.limit);
    return entry;
  }

  get size(): number {
    return this.entries.length;
  }

  /** Lo más reciente primero. */
  recent(limit = this.entries.length): HistoryEntry[] {
    return this.entries.slice(-limit).reverse();
  }

  page(page: number, pageSize = 10): { items: HistoryEntry[]; page: number; pages: number } {
    const pages = Math.max(1, Math.ceil(this.entries.length / pageSize));
    const current = Math.min(pages, Math.max(1, Math.floor(page) || 1));
    const all = this.recent();
    return { items: all.slice((current - 1) * pageSize, current * pageSize), page: current, pages };
  }

  /** Búsqueda por texto en título y artista, lo más reciente primero y sin repetir canción. */
  search(query: string, limit = 10): HistoryEntry[] {
    const needle = normalizeTitle(query);
    const seen = new Set<string>();
    const out: HistoryEntry[] = [];
    for (const entry of this.recent()) {
      const key = songKey(entry.song);
      if (seen.has(key)) continue;
      const hay = `${normalizeTitle(entry.song.title)} ${normalizeTitle(entry.song.author)}`;
      if (needle && !needle.split(" ").every((word) => hay.includes(word))) continue;
      seen.add(key);
      out.push(entry);
      if (out.length >= limit) break;
    }
    return out;
  }

  /** Claves de las últimas `limit` canciones (para no repetir). */
  recentKeys(limit = 50): Set<string> {
    return new Set(this.recent(limit).map((entry) => songKey(entry.song)));
  }

  /** Canciones que se saltaron pronto la última vez que sonaron: el autoplay no debe volver a ponerlas. */
  dislikedKeys(): Set<string> {
    const disliked = new Set<string>();
    for (const entry of this.entries) {
      if (entry.skipped && entry.playedMs < DISLIKE_MS) disliked.add(songKey(entry.song));
      else disliked.delete(songKey(entry.song));
    }
    return disliked;
  }

  /** Artistas de las últimas `limit` canciones, el más reciente primero. */
  recentArtists(limit = 6): string[] {
    return this.recent(limit)
      .map((entry) => primaryArtist(entry.song))
      .filter(Boolean);
  }

  /** Última canción que sonó entera o casi (buena semilla para el autoplay). */
  lastEnjoyed(): Song | null {
    return this.recent().find((entry) => !(entry.skipped && entry.playedMs < DISLIKE_MS))?.song ?? null;
  }

  clear(): void {
    this.entries.length = 0;
  }
}

const histories = new Map<string, PlayHistory>();

export function historyFor(guildId: string): PlayHistory {
  let history = histories.get(guildId);
  if (!history) {
    history = new PlayHistory();
    histories.set(guildId, history);
  }
  return history;
}
