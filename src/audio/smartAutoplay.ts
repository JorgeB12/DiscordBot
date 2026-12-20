import type { Song } from "./musicPlayer.js";
import type { PlayHistory } from "./history.js";
import { isSameSong, primaryArtist, songKey } from "./queueTools.js";

export type AutoplayCandidate = Omit<Song, "requestedBy">;

export type AutoplayContext = {
  /** Claves que no se pueden repetir (recientes, saltadas, en cola). */
  avoidKeys: Set<string>;
  /** Canciones con las que comparar por título (otras subidas del mismo tema). */
  avoidSongs: Pick<Song, "id" | "title" | "url" | "author">[];
  /** Artistas recientes, el más reciente primero. */
  recentArtists: string[];
};

const MIN_MS = 45_000;
const MAX_MS = 15 * 60_000;
const NOT_A_SONG =
  /\b(?:full\s+album|[aá]lbum\s+completo|megamix|mixtape|compilation|recopilaci[oó]n|playlist|\d+\s*hours?|\d+\s*horas?|top\s+\d+|live\s+stream|en\s+vivo\s+completo)\b/i;

/** Penalización por artista ya oído hace poco: cuanto más reciente, más pesa. */
function artistPenalty(artist: string, recent: string[], picked: string[]): number {
  if (!artist) return 0;
  let penalty = picked.includes(artist) ? 12 : 0;
  const at = recent.indexOf(artist);
  if (at >= 0) penalty += Math.max(2, 8 - at * 2);
  return penalty;
}

/**
 * Elige del mix de YouTube canciones que no se repitan, no hayan sido
 * saltadas y varíen de artista. El orden del mix (afinidad) es la base;
 * los artistas recién oídos o ya elegidos bajan puestos.
 */
export function pickAutoplay(candidates: AutoplayCandidate[], context: AutoplayContext, limit: number): AutoplayCandidate[] {
  const pool: { song: AutoplayCandidate; rank: number; artist: string }[] = [];
  candidates.forEach((song, rank) => {
    if (context.avoidKeys.has(songKey(song))) return;
    if (song.durationMs && (song.durationMs < MIN_MS || song.durationMs > MAX_MS)) return;
    if (NOT_A_SONG.test(song.title)) return;
    if (context.avoidSongs.some((other) => isSameSong(song, other))) return;
    if (pool.some((entry) => isSameSong(song, entry.song))) return;
    pool.push({ song, rank, artist: primaryArtist(song) });
  });

  const picks: AutoplayCandidate[] = [];
  const pickedArtists: string[] = [];
  while (picks.length < limit && pool.length) {
    let best = 0;
    let bestScore = Infinity;
    pool.forEach((entry, index) => {
      const score = entry.rank + artistPenalty(entry.artist, context.recentArtists, pickedArtists);
      if (score < bestScore) {
        bestScore = score;
        best = index;
      }
    });
    const [chosen] = pool.splice(best, 1);
    picks.push(chosen!.song);
    if (chosen!.artist) pickedArtists.push(chosen!.artist);
  }
  return picks;
}

export function youtubeId(song: Pick<Song, "id" | "kind">): string | null {
  if (song.kind && song.kind !== "youtube") return null;
  return song.id.match(/^[\w-]{11}$/)?.[0] ?? null;
}

/**
 * Semillas para el autoplay: la última canción que gustó (no saltada enseguida)
 * y otra reciente de distinto artista, para no quedarse encerrado en uno solo.
 */
export function autoplaySeeds(history: PlayHistory, max = 2): Song[] {
  const disliked = history.dislikedKeys();
  const seeds: Song[] = [];
  const artists = new Set<string>();
  for (const entry of history.recent(30)) {
    if (!youtubeId(entry.song) || disliked.has(songKey(entry.song))) continue;
    const artist = primaryArtist(entry.song);
    if (seeds.length && artists.has(artist)) continue;
    seeds.push(entry.song);
    artists.add(artist);
    if (seeds.length >= max) break;
  }
  if (seeds.length) return seeds;
  // Todo lo reciente se saltó enseguida: mejor algo parecido a lo último que pidió alguien que quedarse en silencio.
  const usable = history.recent(30).filter((entry) => youtubeId(entry.song));
  const fallback = usable.find((entry) => !entry.autoplay) ?? usable[0];
  return fallback ? [fallback.song] : [];
}

export type MixFetcher = (videoId: string) => Promise<AutoplayCandidate[]>;

/** Decide qué poner cuando la cola se acaba. */
export async function planAutoplay(options: {
  history: PlayHistory;
  current: Song | null;
  queue: Song[];
  limit: number;
  fetchMix: MixFetcher;
}): Promise<AutoplayCandidate[]> {
  const { history, current, queue, limit, fetchMix } = options;
  const seeds = autoplaySeeds(history);
  if (!seeds.length) return [];

  const recent = history.recent(50).map((entry) => entry.song);
  const context: AutoplayContext = {
    avoidKeys: new Set([...history.recentKeys(100), ...history.dislikedKeys(), ...queue.map(songKey), ...(current ? [songKey(current)] : [])]),
    avoidSongs: [...recent, ...queue, ...(current ? [current] : [])],
    recentArtists: history.recentArtists(6),
  };

  const candidates: AutoplayCandidate[] = [];
  for (const seed of seeds) {
    const id = youtubeId(seed)!;
    const mix = await fetchMix(id).catch(() => [] as AutoplayCandidate[]);
    candidates.push(...mix.filter((song) => song.id !== id));
    if (pickAutoplay(candidates, context, limit).length >= limit) break;
  }
  return pickAutoplay(candidates, context, limit);
}
