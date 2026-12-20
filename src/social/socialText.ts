import { trackParts } from "../discord/voiceStatus.js";

/** Utilidades compartidas por las funciones sociales: normalizar títulos, comparar textos y azar reproducible. */

export type Rng = () => number;

/** Generador pseudoaleatorio con semilla (mulberry32): los tests obtienen siempre el mismo resultado. */
export function seededRng(seed: number): Rng {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffled<T>(items: readonly T[], rng: Rng = Math.random): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j]!, copy[i]!];
  }
  return copy;
}

export function stripAccents(text: string): string {
  return text.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

const NOISE =
  /\b(official|oficial|video|videoclip|audio|lyrics?|letra|visualizer|hd|hq|4k|remaster(ed)?|explicit|clip|music|musica)\b/g;

/** Título reducido a lo esencial: sin "(Official Video)", "feat. …", acentos ni signos. */
export function normalizeTitle(title: string): string {
  return stripAccents(title.toLowerCase())
    .replace(/[([{][^)\]}]*[)\]}]/g, " ")
    .replace(/\b(feat|ft|featuring|prod)\b\.?.*$/g, " ")
    .replace(NOISE, " ")
    .replace(/[^a-z0-9ñ ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Nombre de artista limpio: "Bad Bunny - Topic" o "BadBunnyVEVO" → "bad bunny"/"badbunny". */
export function normalizeArtist(author: string): string {
  return stripAccents(author.toLowerCase())
    .replace(/\s*-\s*topic$/i, "")
    .replace(/vevo$/i, "")
    .replace(/\b(official|oficial|music|musica|records|tv)\b/g, " ")
    .replace(/[^a-z0-9ñ ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Nombre visible del artista (sin "- Topic" ni "VEVO"), para mostrar. */
export function displayArtist(author: string): string {
  return author.replace(/\s*-\s*Topic$/i, "").replace(/VEVO$/i, "").trim() || author;
}

/** Artista de la canción: el del título ("SZA - Good Days") y, si no lo trae, el canal que la subió. */
export function songArtist(song: { title: string; author: string }): string {
  return displayArtist(trackParts(song).artist);
}

/** "1 canción", "3 canciones". */
export function count(amount: number, one: string, many: string): string {
  return `${amount} ${amount === 1 ? one : many}`;
}

/** Clave para detectar la misma canción subida con distintos ids. */
export function songKey(song: { title: string; author: string }): string {
  // "Artista - Título" en el propio título: nos quedamos con el título.
  const raw = song.title.includes(" - ") ? song.title.split(" - ").slice(1).join(" - ") : song.title;
  return `${normalizeTitle(raw) || normalizeTitle(song.title)}|${normalizeArtist(songArtist(song))}`;
}

export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + cost);
    }
    previous = current;
  }
  return previous[b.length]!;
}

/** Parecido entre 0 y 1 (1 = idénticos). */
export function similarity(a: string, b: string): number {
  const longest = Math.max(a.length, b.length);
  if (!longest) return 1;
  return 1 - levenshtein(a, b) / longest;
}

export function jaccard<T>(a: Iterable<T>, b: Iterable<T>): number {
  const left = new Set(a);
  const right = new Set(b);
  if (!left.size && !right.size) return 0;
  let shared = 0;
  for (const item of left) if (right.has(item)) shared++;
  return shared / (left.size + right.size - shared);
}

export function escapeMarkdown(value: string, max = 120): string {
  return value.replace(/\[/g, "(").replace(/\]/g, ")").replace(/([*_`~\\|])/g, "\\$1").slice(0, max);
}
