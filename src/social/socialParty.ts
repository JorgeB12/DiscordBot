import type { Song } from "../audio/musicPlayer.js";
import { DEFAULT_PARTY_SETTINGS, type PartySettings } from "../db/socialStore.js";

/**
 * Modo fiesta: cola equitativa por turnos, votos sobre lo que está en cola,
 * límites por persona y reacciones a la canción que suena. Vive en memoria
 * mientras dura la sesión de voz.
 */

export type PartySong = Pick<Song, "id" | "title" | "durationMs" | "kind"> & { requestedBy: { id: string; name: string } };

export const PARTY_REACTIONS = ["fire", "love", "laugh", "down"] as const;
export type PartyReaction = (typeof PARTY_REACTIONS)[number];
export const REACTION_EMOJI: Record<PartyReaction, string> = { fire: "🔥", love: "❤️", laugh: "😂", down: "👎" };

export const PARTY_BOUNDS = {
  maxPerUser: [1, 20],
  maxSongMinutes: [1, 60],
  cooldownSeconds: [0, 600],
  skipReactionPercent: [10, 100],
} as const satisfies Record<keyof PartySettings, readonly [number, number]>;

export function clampPartySettings(input: Partial<PartySettings>, base: PartySettings = DEFAULT_PARTY_SETTINGS): PartySettings {
  const out = { ...base };
  for (const key of Object.keys(PARTY_BOUNDS) as (keyof PartySettings)[]) {
    const value = input[key];
    if (value === undefined || !Number.isFinite(value)) continue;
    const [min, max] = PARTY_BOUNDS[key];
    out[key] = Math.min(max, Math.max(min, Math.round(value)));
  }
  return out;
}

/** Peticiones de autoplay o de la radio 24/7: no cuentan para límites ni turnos. */
const isAutomatic = (song: PartySong) => !song.requestedBy.id;

export type RequestVerdict<T> = { accepted: T[]; rejected: { song: T; reason: string }[] };

type LogEntry = { title: string; requesterId: string; reactions: Record<PartyReaction, number> };

export class PartySession {
  readonly guildId: string;
  readonly hostId: string;
  readonly startedAt: number;
  settings: PartySettings;
  private readonly arrivals = new WeakMap<object, number>();
  private seq = 0;
  private readonly lastRequest = new Map<string, number>();
  private readonly votes = new WeakMap<object, Map<string, 1 | -1>>();
  private readonly played = new Map<string, number>();
  private reactions = new Map<PartyReaction, Set<string>>();
  private skipTriggered = false;
  private current: PartySong | null = null;
  private readonly log: LogEntry[] = [];

  constructor(guildId: string, hostId: string, settings: PartySettings, now = Date.now()) {
    this.guildId = guildId;
    this.hostId = hostId;
    this.settings = settings;
    this.startedAt = now;
  }

  /** Decide qué canciones de una petición entran según los límites de la fiesta. */
  checkRequest<T extends PartySong>(songs: T[], queue: readonly PartySong[], now = Date.now()): RequestVerdict<T> {
    const verdict: RequestVerdict<T> = { accepted: [], rejected: [] };
    const inQueue = new Map<string, number>();
    for (const song of queue) inQueue.set(song.requestedBy.id, (inQueue.get(song.requestedBy.id) ?? 0) + 1);
    const maxMs = this.settings.maxSongMinutes * 60_000;
    const cooled = new Set<string>();

    for (const song of songs) {
      const user = song.requestedBy.id;
      if (isAutomatic(song)) {
        verdict.accepted.push(song);
        continue;
      }
      const last = this.lastRequest.get(user);
      const waitMs = last === undefined ? 0 : last + this.settings.cooldownSeconds * 1000 - now;
      if (waitMs > 0 && !cooled.has(user)) {
        verdict.rejected.push({ song, reason: `espera ${Math.ceil(waitMs / 1000)} s antes de pedir otra` });
        continue;
      }
      if (song.kind === "stream" || song.durationMs <= 0) {
        verdict.rejected.push({ song, reason: "en modo fiesta no se ponen directos ni radios" });
        continue;
      }
      if (song.durationMs > maxMs) {
        verdict.rejected.push({ song, reason: `dura más de ${this.settings.maxSongMinutes} min` });
        continue;
      }
      const count = inQueue.get(user) ?? 0;
      if (count >= this.settings.maxPerUser) {
        verdict.rejected.push({ song, reason: `ya tienes ${this.settings.maxPerUser} en cola` });
        continue;
      }
      inQueue.set(user, count + 1);
      cooled.add(user);
      verdict.accepted.push(song);
    }
    for (const user of cooled) this.lastRequest.set(user, now);
    return verdict;
  }

  /** Apunta el orden de llegada (desempata dentro de cada turno). */
  noteQueued(songs: readonly PartySong[]): void {
    for (const song of songs) if (!this.arrivals.has(song)) this.arrivals.set(song, this.seq++);
  }

  scoreOf(song: PartySong): number {
    let score = 0;
    for (const value of this.votes.get(song)?.values() ?? []) score += value;
    return score;
  }

  /**
   * Reordena la cola en el sitio. Cada canción tiene un "turno": cuántas
   * canciones de esa persona habrán sonado antes que ella. Se ordena por turno,
   * luego por votos y luego por llegada; así nadie acapara la fiesta.
   */
  order<T extends PartySong>(queue: T[]): void {
    this.noteQueued(queue);
    const perUser = new Map<string, T[]>();
    for (const song of queue) {
      const list = perUser.get(song.requestedBy.id) ?? [];
      list.push(song);
      perUser.set(song.requestedBy.id, list);
    }
    const ranked: { song: T; turn: number; score: number; arrival: number }[] = [];
    for (const [user, songs] of perUser) {
      songs.sort((a, b) => this.scoreOf(b) - this.scoreOf(a) || this.arrivals.get(a)! - this.arrivals.get(b)!);
      const base = this.played.get(user) ?? 0;
      songs.forEach((song, index) =>
        ranked.push({
          song,
          turn: user ? base + index : Number.POSITIVE_INFINITY,
          score: this.scoreOf(song),
          arrival: this.arrivals.get(song)!,
        }),
      );
    }
    ranked.sort((a, b) => a.turn - b.turn || b.score - a.score || a.arrival - b.arrival);
    queue.splice(0, queue.length, ...ranked.map((entry) => entry.song));
  }

  /**
   * Voto (+1/-1) sobre la canción en la posición indicada (1 = siguiente).
   * Repetir el mismo voto lo retira. Si el saldo baja mucho, se propone quitarla.
   */
  vote(queue: readonly PartySong[], position: number, userId: string, value: 1 | -1, listenerCount: number) {
    const song = queue[position - 1];
    if (!song) throw new Error("Esa posición no existe en la cola.");
    if (song.requestedBy.id === userId) throw new Error("No puedes votar tu propia canción.");
    const ballots = this.votes.get(song) ?? new Map<string, 1 | -1>();
    const withdrawn = ballots.get(userId) === value;
    if (withdrawn) ballots.delete(userId);
    else ballots.set(userId, value);
    this.votes.set(song, ballots);
    const score = this.scoreOf(song);
    const removeAt = -Math.max(2, Math.ceil(listenerCount / 2));
    return { song, score, withdrawn, remove: score <= removeAt };
  }

  /** Reacción a la canción que suena (pulsar otra vez la quita). */
  react(userId: string, reaction: PartyReaction, listenerCount: number) {
    if (!this.current) throw new Error("No suena nada a lo que reaccionar.");
    const set = this.reactions.get(reaction) ?? new Set<string>();
    const active = !set.has(userId);
    if (active) set.add(userId);
    else set.delete(userId);
    this.reactions.set(reaction, set);
    const downs = this.reactions.get("down")?.size ?? 0;
    const needed = this.skipThreshold(listenerCount);
    const skip = !this.skipTriggered && reaction === "down" && active && downs >= needed;
    if (skip) this.skipTriggered = true;
    return { counts: this.reactionCounts(), active, skip, downs, needed };
  }

  skipThreshold(listenerCount: number): number {
    const floor = listenerCount >= 2 ? 2 : 1;
    return Math.max(floor, Math.ceil((listenerCount * this.settings.skipReactionPercent) / 100));
  }

  reactionCounts(): Record<PartyReaction, number> {
    const counts = { fire: 0, love: 0, laugh: 0, down: 0 };
    for (const reaction of PARTY_REACTIONS) counts[reaction] = this.reactions.get(reaction)?.size ?? 0;
    return counts;
  }

  get currentSong(): PartySong | null {
    return this.current;
  }

  /** Llamar cuando empieza una canción: cierra las reacciones de la anterior y cuenta el turno. */
  trackStarted(song: PartySong): void {
    this.closeCurrent();
    this.current = song;
    this.reactions = new Map();
    this.skipTriggered = false;
    if (!isAutomatic(song)) this.played.set(song.requestedBy.id, (this.played.get(song.requestedBy.id) ?? 0) + 1);
  }

  private closeCurrent(): void {
    if (!this.current) return;
    this.log.push({ title: this.current.title, requesterId: this.current.requestedBy.id, reactions: this.reactionCounts() });
    this.current = null;
  }

  playedBy(userId: string): number {
    return this.played.get(userId) ?? 0;
  }

  summary(now = Date.now()) {
    this.closeCurrent();
    const score = (entry: LogEntry) => entry.reactions.fire + entry.reactions.love + entry.reactions.laugh - entry.reactions.down;
    const best = [...this.log].sort((a, b) => score(b) - score(a))[0];
    const djs = [...this.played.entries()].sort((a, b) => b[1] - a[1]);
    return {
      durationMs: now - this.startedAt,
      songsPlayed: this.log.length,
      topRequesters: djs.slice(0, 3).map(([userId, songs]) => ({ userId, songs })),
      crowdFavorite: best && score(best) > 0 ? { title: best.title, requesterId: best.requesterId, reactions: best.reactions } : null,
    };
  }
}

/* ───────────────────────────── Registro por servidor ───────────────────────────── */

const parties = new Map<string, PartySession>();

export function startParty(guildId: string, hostId: string, settings: PartySettings, queue: PartySong[] = [], now = Date.now()): PartySession {
  if (parties.has(guildId)) throw new Error("Ya hay una fiesta en marcha. Termínala con `/fiesta terminar`.");
  const party = new PartySession(guildId, hostId, settings, now);
  party.noteQueued(queue);
  parties.set(guildId, party);
  return party;
}

export function getParty(guildId: string): PartySession | undefined {
  return parties.get(guildId);
}

export function endParty(guildId: string, now = Date.now()) {
  const party = parties.get(guildId);
  if (!party) return null;
  parties.delete(guildId);
  return party.summary(now);
}

/** Texto para quien pidió canciones que la fiesta no dejó entrar. */
export function rejectionNotice(rejected: { song: PartySong; reason: string }[]): string | null {
  if (!rejected.length) return null;
  const first = rejected[0]!;
  const more = rejected.length > 1 ? ` (y ${rejected.length - 1} más)` : "";
  return `🎉 Modo fiesta: **${first.song.title.slice(0, 80)}** no entró: ${first.reason}${more}.`;
}
