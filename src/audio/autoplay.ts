import { config } from "../config.js";
import type { Song } from "./musicPlayer.js";
import type { AutoplayCandidate } from "./smartAutoplay.js";
import { ytDlpJson } from "./ytdlp.js";

/**
 * Autoplay: cuando la cola se vacía, seguimos con canciones parecidas a la
 * última. Usamos el "mix" que YouTube genera para cada vídeo (lista RD…),
 * que ya viene ordenado por afinidad y no necesita ninguna API de pago.
 * La selección (sin repetidas, sin saltadas, variando artistas) está en smartAutoplay.ts.
 */

type Entry = { id?: string; title?: string; url?: string; duration?: number; uploader?: string; channel?: string; thumbnails?: { url: string }[] };

/** Canciones del mix de YouTube de un vídeo, en el orden de afinidad de YouTube. */
export async function fetchMix(videoId: string): Promise<AutoplayCandidate[]> {
  const mixUrl = `https://www.youtube.com/watch?v=${videoId}&list=RD${videoId}`;
  let raw: unknown;
  try {
    raw = await ytDlpJson(mixUrl, {
      dumpSingleJson: true,
      flatPlaylist: true,
      skipDownload: true,
      noWarnings: true,
      noCheckCertificates: true,
      playlistEnd: 30,
      ...(config.youtubeCookies ? { cookies: config.youtubeCookies } : {}),
    });
  } catch (error) {
    console.warn("[autoplay] no pude leer el mix de YouTube:", error instanceof Error ? error.message : error);
    return [];
  }
  const body = raw as { entries?: Entry[] };
  const entries = Array.isArray(body.entries) ? body.entries : [];
  return entries
    .filter((entry) => entry.id && entry.id !== videoId)
    .map((entry) => ({
      id: entry.id!,
      title: entry.title ?? entry.id!,
      url: `https://www.youtube.com/watch?v=${entry.id}`,
      durationMs: (entry.duration ?? 0) * 1000,
      thumbnail: entry.thumbnails?.[0]?.url ?? null,
      author: entry.uploader ?? entry.channel ?? "YouTube",
    }));
}

export async function relatedSongs(seed: Song, exclude: Set<string>, limit = 5): Promise<Omit<Song, "requestedBy">[]> {
  const videoId = seed.id.match(/^[\w-]{11}$/)?.[0];
  if (!videoId) return [];
  const picks: Omit<Song, "requestedBy">[] = [];
  for (const entry of await fetchMix(videoId)) {
    if (exclude.has(entry.id)) continue;
    if (entry.durationMs && (entry.durationMs < 45_000 || entry.durationMs > 15 * 60_000)) continue;
    picks.push(entry);
    if (picks.length >= limit) break;
  }
  return picks;
}
