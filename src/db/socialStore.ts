import type { DatabaseSync } from "node:sqlite";
import { getDb } from "./database.js";
import type { LibrarySong } from "./library.js";

/**
 * Datos de las funciones sociales (Bemol 3.0): invitaciones de Blend, Wrapped
 * (solo con consentimiento), perfiles musicales, puntuaciones del quiz y
 * ajustes del modo fiesta. Las tablas se crean la primera vez que se usan.
 */

const migrated = new WeakSet<DatabaseSync>();

export function socialDb(): DatabaseSync {
  const db = getDb();
  if (!migrated.has(db)) {
    migrateSocial(db);
    migrated.add(db);
  }
  return db;
}

function migrateSocial(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS social_blend_invites (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id TEXT NOT NULL,
      from_id TEXT NOT NULL,
      from_name TEXT NOT NULL,
      to_id TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      resolved_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS social_blend_invites_to ON social_blend_invites (to_id, status);

    CREATE TABLE IF NOT EXISTS social_wrapped_optin (
      user_id TEXT PRIMARY KEY,
      opted_in_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS social_plays (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      guild_id TEXT NOT NULL,
      song_id TEXT NOT NULL,
      title TEXT NOT NULL,
      author TEXT NOT NULL,
      url TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      listened_ms INTEGER NOT NULL,
      played_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS social_plays_user ON social_plays (user_id, played_at);

    CREATE TABLE IF NOT EXISTS social_profiles (
      user_id TEXT PRIMARY KEY,
      bio TEXT NOT NULL DEFAULT '',
      genres_json TEXT NOT NULL DEFAULT '[]',
      anthem_json TEXT,
      is_public INTEGER NOT NULL DEFAULT 1,
      show_stats INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS social_quiz_scores (
      guild_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      games INTEGER NOT NULL DEFAULT 0,
      wins INTEGER NOT NULL DEFAULT 0,
      points INTEGER NOT NULL DEFAULT 0,
      correct INTEGER NOT NULL DEFAULT 0,
      answered INTEGER NOT NULL DEFAULT 0,
      best_game INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (guild_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS social_party_settings (
      guild_id TEXT PRIMARY KEY,
      max_per_user INTEGER NOT NULL,
      max_song_minutes INTEGER NOT NULL,
      cooldown_seconds INTEGER NOT NULL,
      skip_reaction_percent INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
}

/* ───────────────────────────── Blend ───────────────────────────── */

export type BlendStatus = "pending" | "accepted" | "declined" | "expired" | "cancelled";

export type BlendInvite = {
  id: number;
  guildId: string;
  fromId: string;
  fromName: string;
  toId: string;
  status: BlendStatus;
  createdAt: number;
  expiresAt: number;
  resolvedAt: number | null;
};

type BlendRow = {
  id: number;
  guild_id: string;
  from_id: string;
  from_name: string;
  to_id: string;
  status: BlendStatus;
  created_at: number;
  expires_at: number;
  resolved_at: number | null;
};

function rowToInvite(row: BlendRow): BlendInvite {
  return {
    id: row.id,
    guildId: row.guild_id,
    fromId: row.from_id,
    fromName: row.from_name,
    toId: row.to_id,
    status: row.status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    resolvedAt: row.resolved_at,
  };
}

export function insertBlendInvite(input: Omit<BlendInvite, "id" | "status" | "resolvedAt">): BlendInvite {
  const result = socialDb()
    .prepare(
      "INSERT INTO social_blend_invites (guild_id, from_id, from_name, to_id, status, created_at, expires_at) VALUES (?, ?, ?, ?, 'pending', ?, ?)",
    )
    .run(input.guildId, input.fromId, input.fromName, input.toId, input.createdAt, input.expiresAt);
  return getBlendInvite(Number(result.lastInsertRowid))!;
}

export function getBlendInvite(id: number): BlendInvite | null {
  const row = socialDb().prepare("SELECT * FROM social_blend_invites WHERE id = ?").get(id) as BlendRow | undefined;
  return row ? rowToInvite(row) : null;
}

export function findPendingInvite(fromId: string, toId: string, now: number): BlendInvite | null {
  const row = socialDb()
    .prepare("SELECT * FROM social_blend_invites WHERE from_id = ? AND to_id = ? AND status = 'pending' AND expires_at > ? ORDER BY id DESC")
    .get(fromId, toId, now) as BlendRow | undefined;
  return row ? rowToInvite(row) : null;
}

export function pendingInvitesFor(toId: string, now: number): BlendInvite[] {
  const rows = socialDb()
    .prepare("SELECT * FROM social_blend_invites WHERE to_id = ? AND status = 'pending' AND expires_at > ? ORDER BY id DESC")
    .all(toId, now) as unknown as BlendRow[];
  return rows.map(rowToInvite);
}

export function setBlendStatus(id: number, status: BlendStatus, now: number): void {
  socialDb().prepare("UPDATE social_blend_invites SET status = ?, resolved_at = ? WHERE id = ?").run(status, now, id);
}

/** Marca como caducadas las pendientes vencidas y borra las resueltas hace más de `keepMs`. */
export function purgeBlendInvites(now: number, keepMs: number): number {
  const db = socialDb();
  db.prepare("UPDATE social_blend_invites SET status = 'expired', resolved_at = ? WHERE status = 'pending' AND expires_at <= ?").run(now, now);
  const result = db.prepare("DELETE FROM social_blend_invites WHERE status != 'pending' AND COALESCE(resolved_at, created_at) < ?").run(now - keepMs);
  return Number(result.changes);
}

/* ───────────────────────────── Wrapped ───────────────────────────── */

export type PlayRecord = {
  userId: string;
  guildId: string;
  songId: string;
  title: string;
  author: string;
  url: string;
  durationMs: number;
  listenedMs: number;
  playedAt: number;
};

type PlayRow = {
  user_id: string;
  guild_id: string;
  song_id: string;
  title: string;
  author: string;
  url: string;
  duration_ms: number;
  listened_ms: number;
  played_at: number;
};

export function setWrappedOptIn(userId: string, on: boolean, now: number): void {
  if (on) {
    socialDb().prepare("INSERT OR IGNORE INTO social_wrapped_optin (user_id, opted_in_at) VALUES (?, ?)").run(userId, now);
  } else {
    socialDb().prepare("DELETE FROM social_wrapped_optin WHERE user_id = ?").run(userId);
  }
}

export function wrappedOptInSince(userId: string): number | null {
  const row = socialDb().prepare("SELECT opted_in_at FROM social_wrapped_optin WHERE user_id = ?").get(userId) as
    | { opted_in_at: number }
    | undefined;
  return row?.opted_in_at ?? null;
}

/** De esos usuarios, los que activaron Wrapped. */
export function optedInAmong(userIds: string[]): Set<string> {
  if (!userIds.length) return new Set();
  const placeholders = userIds.map(() => "?").join(",");
  const rows = socialDb()
    .prepare(`SELECT user_id FROM social_wrapped_optin WHERE user_id IN (${placeholders})`)
    .all(...userIds) as unknown as { user_id: string }[];
  return new Set(rows.map((row) => row.user_id));
}

export function insertPlays(plays: PlayRecord[]): void {
  if (!plays.length) return;
  const insert = socialDb().prepare(
    "INSERT INTO social_plays (user_id, guild_id, song_id, title, author, url, duration_ms, listened_ms, played_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  for (const play of plays) {
    insert.run(play.userId, play.guildId, play.songId, play.title, play.author, play.url, play.durationMs, play.listenedMs, play.playedAt);
  }
}

export function playsFor(userId: string, since = 0, until = Number.MAX_SAFE_INTEGER): PlayRecord[] {
  const rows = socialDb()
    .prepare("SELECT * FROM social_plays WHERE user_id = ? AND played_at >= ? AND played_at < ? ORDER BY played_at")
    .all(userId, since, until) as unknown as PlayRow[];
  return rows.map((row) => ({
    userId: row.user_id,
    guildId: row.guild_id,
    songId: row.song_id,
    title: row.title,
    author: row.author,
    url: row.url,
    durationMs: row.duration_ms,
    listenedMs: row.listened_ms,
    playedAt: row.played_at,
  }));
}

export function deletePlays(userId: string): number {
  return Number(socialDb().prepare("DELETE FROM social_plays WHERE user_id = ?").run(userId).changes);
}

export function purgePlaysBefore(cutoff: number): number {
  return Number(socialDb().prepare("DELETE FROM social_plays WHERE played_at < ?").run(cutoff).changes);
}

/* ───────────────────────────── Perfiles ───────────────────────────── */

export type MusicProfile = {
  userId: string;
  bio: string;
  genres: string[];
  anthem: LibrarySong | null;
  isPublic: boolean;
  /** Mostrar en el perfil los artistas más escuchados (requiere Wrapped activado). */
  showStats: boolean;
  createdAt: number;
  updatedAt: number;
};

type ProfileRow = {
  user_id: string;
  bio: string;
  genres_json: string;
  anthem_json: string | null;
  is_public: number;
  show_stats: number;
  created_at: number;
  updated_at: number;
};

export function getProfile(userId: string): MusicProfile | null {
  const row = socialDb().prepare("SELECT * FROM social_profiles WHERE user_id = ?").get(userId) as ProfileRow | undefined;
  if (!row) return null;
  return {
    userId: row.user_id,
    bio: row.bio,
    genres: JSON.parse(row.genres_json) as string[],
    anthem: row.anthem_json ? (JSON.parse(row.anthem_json) as LibrarySong) : null,
    isPublic: Boolean(row.is_public),
    showStats: Boolean(row.show_stats),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function upsertProfile(profile: MusicProfile): void {
  socialDb()
    .prepare(
      `INSERT INTO social_profiles (user_id, bio, genres_json, anthem_json, is_public, show_stats, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET bio = excluded.bio, genres_json = excluded.genres_json, anthem_json = excluded.anthem_json,
         is_public = excluded.is_public, show_stats = excluded.show_stats, updated_at = excluded.updated_at`,
    )
    .run(
      profile.userId,
      profile.bio,
      JSON.stringify(profile.genres),
      profile.anthem ? JSON.stringify(profile.anthem) : null,
      profile.isPublic ? 1 : 0,
      profile.showStats ? 1 : 0,
      profile.createdAt,
      profile.updatedAt,
    );
}

export function deleteProfileRow(userId: string): boolean {
  return Number(socialDb().prepare("DELETE FROM social_profiles WHERE user_id = ?").run(userId).changes) > 0;
}

/* ───────────────────────────── Quiz ───────────────────────────── */

export type QuizScore = {
  guildId: string;
  userId: string;
  games: number;
  wins: number;
  points: number;
  correct: number;
  answered: number;
  bestGame: number;
};

type QuizRow = {
  guild_id: string;
  user_id: string;
  games: number;
  wins: number;
  points: number;
  correct: number;
  answered: number;
  best_game: number;
};

function rowToScore(row: QuizRow): QuizScore {
  return {
    guildId: row.guild_id,
    userId: row.user_id,
    games: row.games,
    wins: row.wins,
    points: row.points,
    correct: row.correct,
    answered: row.answered,
    bestGame: row.best_game,
  };
}

export function addQuizResult(
  guildId: string,
  userId: string,
  result: { points: number; correct: number; answered: number; won: boolean },
  now: number,
): void {
  socialDb()
    .prepare(
      `INSERT INTO social_quiz_scores (guild_id, user_id, games, wins, points, correct, answered, best_game, updated_at)
       VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(guild_id, user_id) DO UPDATE SET
         games = games + 1, wins = wins + excluded.wins, points = points + excluded.points,
         correct = correct + excluded.correct, answered = answered + excluded.answered,
         best_game = MAX(best_game, excluded.best_game), updated_at = excluded.updated_at`,
    )
    .run(guildId, userId, result.won ? 1 : 0, result.points, result.correct, result.answered, result.points, now);
}

export function quizLeaderboard(guildId: string, limit = 10): QuizScore[] {
  const rows = socialDb()
    .prepare("SELECT * FROM social_quiz_scores WHERE guild_id = ? ORDER BY points DESC, wins DESC, updated_at ASC LIMIT ?")
    .all(guildId, limit) as unknown as QuizRow[];
  return rows.map(rowToScore);
}

export function quizScoreOf(guildId: string, userId: string): QuizScore | null {
  const row = socialDb().prepare("SELECT * FROM social_quiz_scores WHERE guild_id = ? AND user_id = ?").get(guildId, userId) as QuizRow | undefined;
  return row ? rowToScore(row) : null;
}

export function deleteQuizScores(userId: string): number {
  return Number(socialDb().prepare("DELETE FROM social_quiz_scores WHERE user_id = ?").run(userId).changes);
}

/* ───────────────────────────── Modo fiesta ───────────────────────────── */

export type PartySettings = {
  maxPerUser: number;
  maxSongMinutes: number;
  cooldownSeconds: number;
  /** Porcentaje de oyentes que deben reaccionar 👎 para saltar la canción. */
  skipReactionPercent: number;
};

export const DEFAULT_PARTY_SETTINGS: PartySettings = {
  maxPerUser: 3,
  maxSongMinutes: 10,
  cooldownSeconds: 20,
  skipReactionPercent: 50,
};

export function getPartySettings(guildId: string): PartySettings {
  const row = socialDb().prepare("SELECT * FROM social_party_settings WHERE guild_id = ?").get(guildId) as
    | { max_per_user: number; max_song_minutes: number; cooldown_seconds: number; skip_reaction_percent: number }
    | undefined;
  if (!row) return { ...DEFAULT_PARTY_SETTINGS };
  return {
    maxPerUser: row.max_per_user,
    maxSongMinutes: row.max_song_minutes,
    cooldownSeconds: row.cooldown_seconds,
    skipReactionPercent: row.skip_reaction_percent,
  };
}

export function savePartySettings(guildId: string, settings: PartySettings, now: number): void {
  socialDb()
    .prepare(
      `INSERT INTO social_party_settings (guild_id, max_per_user, max_song_minutes, cooldown_seconds, skip_reaction_percent, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(guild_id) DO UPDATE SET max_per_user = excluded.max_per_user, max_song_minutes = excluded.max_song_minutes,
         cooldown_seconds = excluded.cooldown_seconds, skip_reaction_percent = excluded.skip_reaction_percent, updated_at = excluded.updated_at`,
    )
    .run(guildId, settings.maxPerUser, settings.maxSongMinutes, settings.cooldownSeconds, settings.skipReactionPercent, now);
}

/* ───────────────────────────── Acceso y borrado total ───────────────────────────── */

/** Todo lo social guardado de un usuario, para entregárselo (no incluye playlists ni favoritos). */
export function exportSocialData(userId: string) {
  const db = socialDb();
  const quizScores = (db.prepare("SELECT * FROM social_quiz_scores WHERE user_id = ?").all(userId) as unknown as QuizRow[]).map(rowToScore);
  const blendInvites = (db.prepare("SELECT * FROM social_blend_invites WHERE from_id = ? OR to_id = ?").all(userId, userId) as unknown as BlendRow[]).map(
    rowToInvite,
  );
  return {
    userId,
    exportedAt: new Date().toISOString(),
    wrapped: { optedInAt: wrappedOptInSince(userId), plays: playsFor(userId) },
    profile: getProfile(userId),
    quizScores,
    blendInvites,
  };
}

export type SocialDeletion = { plays: number; wrapped: boolean; profile: boolean; quizScores: number; blendInvites: number };

/** Borra todo lo social asociado a un usuario (no toca playlists ni favoritos). */
export function deleteAllSocialData(userId: string): SocialDeletion {
  const db = socialDb();
  const wrapped = wrappedOptInSince(userId) !== null;
  setWrappedOptIn(userId, false, 0);
  const plays = deletePlays(userId);
  const profile = deleteProfileRow(userId);
  const quizScores = deleteQuizScores(userId);
  const blendInvites = Number(db.prepare("DELETE FROM social_blend_invites WHERE from_id = ? OR to_id = ?").run(userId, userId).changes);
  return { plays, wrapped, profile, quizScores, blendInvites };
}
