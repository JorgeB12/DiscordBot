import { listFavorites, type LibrarySong } from "../db/library.js";
import { deleteProfileRow, getProfile, quizScoreOf, upsertProfile, type MusicProfile } from "../db/socialStore.js";
import { jaccard, normalizeArtist, songArtist, songKey, stripAccents } from "./socialText.js";
import { topArtistsOf } from "./socialWrapped.js";

/** Perfiles musicales: bio, géneros, canción insignia y, si se quiere, estadísticas de Wrapped. */

export const PROFILE_LIMITS = { bio: 200, genres: 5, genreLength: 24 };

export type ProfilePatch = {
  bio?: string;
  /** Lista separada por comas. */
  genres?: string;
  anthem?: LibrarySong | null;
  isPublic?: boolean;
  showStats?: boolean;
};

export function parseGenres(text: string): string[] {
  const seen = new Set<string>();
  const genres: string[] = [];
  for (const raw of text.split(/[,;\n]/)) {
    const genre = raw.trim().replace(/\s+/g, " ").slice(0, PROFILE_LIMITS.genreLength);
    const key = stripAccents(genre.toLowerCase());
    if (!genre || seen.has(key)) continue;
    seen.add(key);
    genres.push(genre);
    if (genres.length >= PROFILE_LIMITS.genres) break;
  }
  return genres;
}

export function updateProfile(userId: string, patch: ProfilePatch, now = Date.now()): MusicProfile {
  const current = getProfile(userId);
  const profile: MusicProfile = {
    userId,
    bio: patch.bio !== undefined ? patch.bio.trim().slice(0, PROFILE_LIMITS.bio) : (current?.bio ?? ""),
    genres: patch.genres !== undefined ? parseGenres(patch.genres) : (current?.genres ?? []),
    anthem: patch.anthem !== undefined ? patch.anthem : (current?.anthem ?? null),
    isPublic: patch.isPublic ?? current?.isPublic ?? true,
    showStats: patch.showStats ?? current?.showStats ?? false,
    createdAt: current?.createdAt ?? now,
    updatedAt: now,
  };
  upsertProfile(profile);
  return profile;
}

export function deleteProfile(userId: string): boolean {
  return deleteProfileRow(userId);
}

export type ProfileView = {
  profile: MusicProfile | null;
  /** Falso si el perfil es privado y quien mira no es su dueño. */
  visible: boolean;
  favoritesCount: number;
  topArtists: string[];
  quizPoints: number | null;
};

export function viewProfile(viewerId: string, targetId: string, guildId?: string): ProfileView {
  const profile = getProfile(targetId);
  const own = viewerId === targetId;
  const visible = own || Boolean(profile?.isPublic);
  if (!visible) return { profile: null, visible: false, favoritesCount: 0, topArtists: [], quizPoints: null };
  const showStats = own || Boolean(profile?.showStats);
  return {
    profile,
    visible: true,
    favoritesCount: listFavorites(targetId).length,
    topArtists: showStats ? topArtistsOf(targetId, 5) : [],
    quizPoints: guildId ? (quizScoreOf(guildId, targetId)?.points ?? null) : null,
  };
}

export type Compatibility = {
  score: number;
  sharedSongs: LibrarySong[];
  sharedArtists: string[];
  sharedGenres: string[];
};

function artistsOf(userId: string, favorites: LibrarySong[], useStats: boolean): Map<string, string> {
  const names = new Map<string, string>();
  for (const song of favorites) {
    const artist = songArtist(song);
    names.set(normalizeArtist(artist), artist);
  }
  if (useStats) for (const name of topArtistsOf(userId, 15)) names.set(normalizeArtist(name), name);
  names.delete("");
  return names;
}

/**
 * Compatibilidad 0-100 entre dos personas: favoritas en común, artistas y
 * géneros. Los artistas de Wrapped solo cuentan si cada uno lo permite en su perfil.
 */
export function compatibility(viewerId: string, targetId: string): Compatibility {
  if (viewerId === targetId) throw new Error("Prueba con otra persona 😉");
  const mine = getProfile(viewerId);
  const theirs = getProfile(targetId);
  if (!theirs?.isPublic) throw new Error("Esa persona no tiene un perfil musical público.");

  const favA = listFavorites(viewerId);
  const favB = listFavorites(targetId);
  const keysB = new Set(favB.map(songKey));
  const sharedSongs = favA.filter((song) => keysB.has(songKey(song)));

  const artistsA = artistsOf(viewerId, favA, Boolean(mine?.showStats));
  const artistsB = artistsOf(targetId, favB, theirs.showStats);
  const sharedArtists = [...artistsA.keys()].filter((key) => artistsB.has(key)).map((key) => artistsA.get(key)!);

  const genresA = (mine?.genres ?? []).map((genre) => stripAccents(genre.toLowerCase()));
  const genresB = new Map(theirs.genres.map((genre) => [stripAccents(genre.toLowerCase()), genre]));
  const sharedGenres = genresA.filter((genre) => genresB.has(genre)).map((genre) => genresB.get(genre)!);

  const parts: [number, number][] = [];
  if (favA.length || favB.length) parts.push([jaccard(favA.map(songKey), keysB), 0.5]);
  if (artistsA.size || artistsB.size) parts.push([jaccard(artistsA.keys(), artistsB.keys()), 0.3]);
  if (genresA.length || genresB.size) parts.push([jaccard(genresA, genresB.keys()), 0.2]);
  const weight = parts.reduce((sum, [, w]) => sum + w, 0);
  // Jaccard es severo con colecciones grandes: la raíz cuadrada da números más intuitivos.
  const raw = weight ? parts.reduce((sum, [value, w]) => sum + Math.sqrt(value) * w, 0) / weight : 0;
  return { score: Math.round(raw * 100), sharedSongs: sharedSongs.slice(0, 10), sharedArtists: sharedArtists.slice(0, 10), sharedGenres };
}
