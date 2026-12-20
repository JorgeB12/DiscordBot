import type { Song } from "./musicPlayer.js";

type SongLike = Pick<Song, "id" | "title" | "url" | "author">;

const TITLE_NOISE =
  /[([](?:[^)\]]*?\b(?:official|oficial|video|v[ií]deo|audio|lyrics?|letra|visuali[sz]er|hd|hq|4k|remaster(?:ed)?(?:\s+\d{4})?|explicit|clean)\b[^)\]]*)[)\]]/gi;

function fold(value: string): string {
  return value
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase();
}

/** Título sin adornos de subida: "(Official Video)", "[Audio]", "| Lyrics", feats. */
export function normalizeTitle(title: string): string {
  return fold(title)
    .replace(TITLE_NOISE, " ")
    .replace(/\|.*$/, " ")
    .replace(/\b(?:official\s+(?:music\s+)?video|official\s+audio|audio\s+oficial|video\s+oficial|lyrics?|letra)\b/g, " ")
    .replace(/\(?\b(?:feat|ft|featuring)\.?\s[^)\-]*\)?/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** Canal/artista sin "- Topic", "VEVO", "Official". */
export function normalizeArtist(author: string): string {
  return fold(author)
    .replace(/\s*-\s*topic$/, "")
    .replace(/vevo$/, "")
    .replace(/\b(?:official|oficial|music|musica|channel|canal|records)\b/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/**
 * Artista principal de una canción: el canal si es de artista; si el título
 * viene como "Artista - Tema", la parte de antes del guion.
 */
export function primaryArtist(song: Pick<Song, "title" | "author">): string {
  const channel = normalizeArtist(song.author);
  const dash = song.title.match(/^\s*([^-–—]{2,60}?)\s+[-–—]\s+\S/);
  const fromTitle = dash ? normalizeArtist(dash[1]!.split(/,|&|\s+x\s+|\s+ft\.?\s|\s+feat\.?\s/i)[0]!) : "";
  const generic =
    !channel || /^(?:youtube|en directo)$/.test(channel) || /\b(?:records|music|tv|lyrics?|entertainment)\b/i.test(song.author);
  return generic && fromTitle ? fromTitle : channel || fromTitle;
}

/** Clave estable de una canción: id de YouTube, o la URL sin parámetros de seguimiento. */
export function songKey(song: Pick<Song, "id" | "url">): string {
  const yt = song.id.match(/^[\w-]{11}$/)?.[0] ?? song.url.match(/(?:v=|youtu\.be\/|shorts\/)([\w-]{11})/)?.[0]?.slice(-11);
  if (yt) return `yt:${yt}`;
  try {
    const url = new URL(song.url);
    for (const param of [...url.searchParams.keys()]) {
      if (/^(utm_|si$|feature$|ref$)/i.test(param)) url.searchParams.delete(param);
    }
    return `url:${url.host.replace(/^www\./, "")}${url.pathname.replace(/\/$/, "")}${url.search}`.toLowerCase();
  } catch {
    return `id:${song.id}`;
  }
}

/** Título limpio sin el prefijo "Artista - " cuando ese prefijo es el propio artista. */
/** Nombre sin espacios: "DaftPunkVEVO" y "Daft Punk - Topic" quedan iguales. */
function compactName(name: string): string {
  return name.replace(/\s+/g, "");
}

export function coreTitle(song: Pick<Song, "title" | "author">): string {
  const dash = song.title.match(/^\s*(.+?)\s+[-–—]\s+(.+)$/);
  if (dash && compactName(normalizeArtist(dash[1]!)).startsWith(compactName(primaryArtist(song)) || "\u0000")) return normalizeTitle(dash[2]!);
  return normalizeTitle(song.title);
}

/** "SZA - Cry Baby (Lyrics)" → "sza|crybaby"; null si el título no trae el artista. */
function namedInTitle(title: string): string | null {
  const dash = title.match(/^\s*([^-–—]{2,60}?)\s+[-–—]\s+(.+)$/);
  if (!dash) return null;
  const artist = compactName(normalizeArtist(dash[1]!));
  const name = compactName(normalizeTitle(dash[2]!));
  return artist && name.length >= 3 ? `${artist}|${name}` : null;
}

/** Misma canción: misma clave, o mismo título limpio del mismo artista (otra subida del mismo tema). */
export function isSameSong(a: SongLike, b: SongLike): boolean {
  if (songKey(a) === songKey(b)) return true;
  // "Artista - Tema" en los dos títulos: son la misma aunque las suban canales distintos (letras, fans...).
  const namedA = namedInTitle(a.title);
  if (namedA && namedA === namedInTitle(b.title)) return true;
  // Sin espacios: "Crybaby" y "Cry Baby" son la misma.
  const titleA = compactName(coreTitle(a));
  if (titleA.length < 3 || titleA !== compactName(coreTitle(b))) return false;
  const artistA = compactName(primaryArtist(a));
  const artistB = compactName(primaryArtist(b));
  return Boolean(artistA && artistB && (artistA === artistB || artistA.includes(artistB) || artistB.includes(artistA)));
}

/** Posición (1 = la que suena, 2… = cola) de una canción ya presente, o null. */
export function findDuplicate(song: SongLike, current: SongLike | null, queue: readonly SongLike[]): { position: number; inQueue: boolean } | null {
  if (current && isSameSong(song, current)) return { position: 0, inQueue: false };
  const index = queue.findIndex((queued) => isSameSong(song, queued));
  return index >= 0 ? { position: index + 1, inQueue: true } : null;
}

/** Separa las canciones nuevas de las que ya suenan/están en cola (o repetidas dentro del lote). */
export function splitDuplicates<T extends SongLike>(songs: readonly T[], current: SongLike | null, queue: readonly SongLike[]): { fresh: T[]; duplicates: T[] } {
  const fresh: T[] = [];
  const duplicates: T[] = [];
  for (const song of songs) {
    if (findDuplicate(song, current, queue) || fresh.some((other) => isSameSong(song, other))) duplicates.push(song);
    else fresh.push(song);
  }
  return { fresh, duplicates };
}

/** ¿La puso el autoplay (y no una persona ni la radio 24/7)? */
export function isAutoplaySong(song: Pick<Song, "requestedBy">): boolean {
  return !song.requestedBy.id && song.requestedBy.name === "Autoplay";
}

/** Encola lo que pide la gente por delante de lo que el autoplay dejó al final de la cola. */
export function pushRequested(queue: Song[], songs: Song[]): void {
  let at = queue.length;
  while (at > 0 && isAutoplaySong(queue[at - 1]!)) at--;
  queue.splice(at, 0, ...songs);
}

/** Mueve en sitio de la posición `from` a `to` (base 1). Devuelve la canción movida o null si no es válido. */
export function moveInQueue<T>(queue: T[], from: number, to: number): T | null {
  if (!Number.isInteger(from) || !Number.isInteger(to)) return null;
  if (from < 1 || from > queue.length) return null;
  const target = Math.min(Math.max(1, to), queue.length);
  const [item] = queue.splice(from - 1, 1);
  queue.splice(target - 1, 0, item!);
  return item!;
}
