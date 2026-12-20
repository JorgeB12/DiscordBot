import type { LibrarySong } from "../db/library.js";
import { addQuizResult } from "../db/socialStore.js";
import { displayArtist, normalizeTitle, shuffled, similarity, songKey, type Rng } from "./socialText.js";

/**
 * Quiz de fragmentos: suena un trozo de una canción y hay que adivinar cuál es.
 * Este módulo es solo la lógica (rondas, opciones y puntuación); el audio y
 * Discord los pone `socialQuizRunner.ts`.
 */

export const QUIZ = {
  minPool: 4,
  maxRounds: 15,
  defaultRounds: 5,
  clipMs: 15_000,
  answerMs: 25_000,
  choices: 4,
  basePoints: 1000,
  minPoints: 300,
  firstBonus: 200,
  streakBonus: 100,
  maxStreakBonus: 300,
};

export type QuizSettings = { rounds: number; clipMs: number; answerMs: number; choices: number };

export type QuizChoice = { label: string; songId: string };

export type QuizRound = {
  index: number;
  total: number;
  song: LibrarySong;
  choices: QuizChoice[];
  correctIndex: number;
  offsetMs: number;
  startedAt: number;
};

export type PlayerScore = { userId: string; points: number; correct: number; answered: number; streak: number; bestStreak: number };

export type RoundResult = {
  round: QuizRound;
  answers: { userId: string; choice: number; correct: boolean; points: number; elapsedMs: number }[];
  firstCorrect: string | null;
};

type Answer = { choice: number; correct: boolean; at: number };

/** Canciones aptas para el quiz: sin directos, sin repetidas y con duración suficiente. */
export function buildQuizPool(sources: LibrarySong[][], clipMs = QUIZ.clipMs): LibrarySong[] {
  const seen = new Set<string>();
  const pool: LibrarySong[] = [];
  for (const song of sources.flat()) {
    if (song.kind === "stream") continue;
    if (song.durationMs > 0 && song.durationMs < clipMs + 20_000) continue;
    const key = songKey(song);
    if (seen.has(song.id) || seen.has(key)) continue;
    seen.add(song.id);
    seen.add(key);
    pool.push(song);
  }
  return pool;
}

/** Punto de inicio del fragmento: lejos de la intro y del final. */
export function pickOffset(song: Pick<LibrarySong, "durationMs">, clipMs: number, rng: Rng): number {
  if (song.durationMs <= 0) return 20_000;
  const start = song.durationMs * 0.2;
  const end = Math.max(start, song.durationMs * 0.75 - clipMs);
  return Math.round(start + rng() * (end - start));
}

export function choiceLabel(song: LibrarySong): string {
  const artist = displayArtist(song.author);
  const title = song.title.length > 60 ? `${song.title.slice(0, 59)}…` : song.title;
  const label = title.toLowerCase().includes(artist.toLowerCase()) ? title : `${title} — ${artist}`;
  return label.slice(0, 80);
}

/** ¿El texto escrito acierta la canción? Tolera acentos, mayúsculas, erratas y "(Official Video)". */
export function matchesAnswer(guess: string, song: Pick<LibrarySong, "title">): boolean {
  const typed = normalizeTitle(guess);
  if (typed.length < 2) return false;
  const candidates = new Set([normalizeTitle(song.title)]);
  if (song.title.includes(" - ")) candidates.add(normalizeTitle(song.title.split(" - ").slice(1).join(" - ")));
  for (const target of candidates) {
    if (!target) continue;
    if (similarity(typed, target) >= 0.8) return true;
    if (typed.length >= 4 && target.includes(typed) && typed.length >= target.length * 0.6) return true;
  }
  return false;
}

export class QuizGame {
  readonly guildId: string;
  readonly hostId: string;
  readonly settings: QuizSettings;
  private readonly pool: LibrarySong[];
  private readonly plan: LibrarySong[];
  private readonly rng: Rng;
  private readonly players = new Map<string, PlayerScore>();
  private round: QuizRound | null = null;
  private answers = new Map<string, Answer>();
  private finished = false;
  readonly history: RoundResult[] = [];

  constructor(options: { guildId: string; hostId: string; pool: LibrarySong[]; settings?: Partial<QuizSettings>; rng?: Rng }) {
    const settings = { rounds: QUIZ.defaultRounds, clipMs: QUIZ.clipMs, answerMs: QUIZ.answerMs, choices: QUIZ.choices, ...options.settings };
    if (options.pool.length < QUIZ.minPool) {
      throw new Error(`Necesito al menos ${QUIZ.minPool} canciones distintas para el quiz (hay ${options.pool.length}).`);
    }
    this.guildId = options.guildId;
    this.hostId = options.hostId;
    this.rng = options.rng ?? Math.random;
    this.pool = options.pool;
    const rounds = Math.max(1, Math.min(settings.rounds, QUIZ.maxRounds, options.pool.length));
    this.settings = {
      rounds,
      clipMs: Math.min(30_000, Math.max(5_000, settings.clipMs)),
      answerMs: Math.max(settings.clipMs, Math.min(60_000, settings.answerMs)),
      choices: Math.max(2, Math.min(5, settings.choices, options.pool.length)),
    };
    this.plan = shuffled(options.pool, this.rng).slice(0, rounds);
    this.join(options.hostId);
  }

  join(userId: string): void {
    if (!this.players.has(userId)) this.players.set(userId, { userId, points: 0, correct: 0, answered: 0, streak: 0, bestStreak: 0 });
  }

  get playerIds(): string[] {
    return [...this.players.keys()];
  }

  get currentRound(): QuizRound | null {
    return this.round;
  }

  get roundsPlayed(): number {
    return this.history.length;
  }

  get isOver(): boolean {
    return this.finished || this.history.length >= this.plan.length;
  }

  startRound(now = Date.now()): QuizRound {
    if (this.round) throw new Error("Ya hay una ronda en curso.");
    if (this.isOver) throw new Error("El quiz ya terminó.");
    const song = this.plan[this.history.length]!;
    const usedTitles = new Set([normalizeTitle(song.title)]);
    const distractors: LibrarySong[] = [];
    for (const other of shuffled(this.pool, this.rng)) {
      if (distractors.length >= this.settings.choices - 1) break;
      const title = normalizeTitle(other.title);
      if (other.id === song.id || usedTitles.has(title)) continue;
      usedTitles.add(title);
      distractors.push(other);
    }
    const options = shuffled([song, ...distractors], this.rng);
    this.answers = new Map();
    this.round = {
      index: this.history.length + 1,
      total: this.plan.length,
      song,
      choices: options.map((option) => ({ label: choiceLabel(option), songId: option.id })),
      correctIndex: options.indexOf(song),
      offsetMs: pickOffset(song, this.settings.clipMs, this.rng),
      startedAt: now,
    };
    return this.round;
  }

  /** Reinicia el reloj de la ronda (cuando el fragmento empieza a sonar de verdad). */
  restartClock(now = Date.now()): void {
    if (this.round) this.round.startedAt = now;
  }

  /** Una respuesta por persona y ronda. Quien responde se une al quiz. */
  answer(userId: string, choice: number, now = Date.now()): { accepted: boolean; reason?: string } {
    const round = this.round;
    if (!round) return { accepted: false, reason: "No hay ninguna ronda abierta." };
    if (now - round.startedAt > this.settings.answerMs) return { accepted: false, reason: "Se acabó el tiempo de esta ronda." };
    if (this.answers.has(userId)) return { accepted: false, reason: "Ya respondiste en esta ronda." };
    if (!Number.isInteger(choice) || choice < 0 || choice >= round.choices.length) return { accepted: false, reason: "Opción no válida." };
    this.join(userId);
    this.answers.set(userId, { choice, correct: choice === round.correctIndex, at: now });
    return { accepted: true };
  }

  answerText(userId: string, text: string, now = Date.now()): { accepted: boolean; reason?: string } {
    const round = this.round;
    if (!round) return { accepted: false, reason: "No hay ninguna ronda abierta." };
    const correct = matchesAnswer(text, round.song);
    // Un texto que no acierta cuenta como una opción incorrecta cualquiera.
    const wrong = round.correctIndex === 0 ? 1 : 0;
    return this.answer(userId, correct ? round.correctIndex : wrong, now);
  }

  allAnswered(): boolean {
    return this.players.size > 0 && [...this.players.keys()].every((id) => this.answers.has(id));
  }

  answeredCount(): number {
    return this.answers.size;
  }

  closeRound(): RoundResult {
    const round = this.round;
    if (!round) throw new Error("No hay ninguna ronda abierta.");
    const ordered = [...this.answers.entries()].sort((a, b) => a[1].at - b[1].at);
    const firstCorrect = ordered.find(([, answer]) => answer.correct)?.[0] ?? null;
    const result: RoundResult = { round, answers: [], firstCorrect };

    for (const player of this.players.values()) {
      const answer = this.answers.get(player.userId);
      if (!answer) {
        player.streak = 0;
        continue;
      }
      player.answered++;
      const elapsedMs = Math.max(0, answer.at - round.startedAt);
      let points = 0;
      if (answer.correct) {
        player.correct++;
        player.streak++;
        player.bestStreak = Math.max(player.bestStreak, player.streak);
        const speed = 1 - Math.min(1, elapsedMs / this.settings.answerMs);
        points = Math.max(QUIZ.minPoints, Math.round(QUIZ.basePoints * (0.3 + 0.7 * speed)));
        if (player.userId === firstCorrect) points += QUIZ.firstBonus;
        points += Math.min(QUIZ.maxStreakBonus, QUIZ.streakBonus * (player.streak - 1));
        player.points += points;
      } else {
        player.streak = 0;
      }
      result.answers.push({ userId: player.userId, choice: answer.choice, correct: answer.correct, points, elapsedMs });
    }
    result.answers.sort((a, b) => b.points - a.points || a.elapsedMs - b.elapsedMs);
    this.history.push(result);
    this.round = null;
    return result;
  }

  /** Anula la ronda abierta (el fragmento no sonó): nadie puntúa ni pierde su racha. */
  voidRound(): RoundResult {
    const round = this.round;
    if (!round) throw new Error("No hay ninguna ronda abierta.");
    const result: RoundResult = { round, answers: [], firstCorrect: null };
    this.history.push(result);
    this.round = null;
    this.answers = new Map();
    return result;
  }

  standings(): PlayerScore[] {
    return [...this.players.values()].sort((a, b) => b.points - a.points || b.correct - a.correct);
  }

  /** Cierra la partida; con `persist` suma los puntos al ranking del servidor. */
  finish(options: { persist?: boolean; now?: number } = {}): { standings: PlayerScore[]; winners: string[] } {
    if (this.round) this.closeRound();
    this.finished = true;
    const standings = this.standings();
    const top = standings[0]?.points ?? 0;
    const winners = top > 0 ? standings.filter((player) => player.points === top).map((player) => player.userId) : [];
    if (options.persist) {
      const now = options.now ?? Date.now();
      for (const player of standings) {
        if (!player.answered) continue;
        addQuizResult(this.guildId, player.userId, { points: player.points, correct: player.correct, answered: player.answered, won: winners.includes(player.userId) }, now);
      }
    }
    return { standings, winners };
  }
}

/* ───────────────────────────── Registro por servidor ───────────────────────────── */

const games = new Map<string, QuizGame>();

export function registerQuiz(game: QuizGame): void {
  if (games.has(game.guildId)) throw new Error("Ya hay un quiz en marcha en este servidor.");
  games.set(game.guildId, game);
}

export function getQuiz(guildId: string): QuizGame | undefined {
  return games.get(guildId);
}

export function unregisterQuiz(guildId: string): void {
  games.delete(guildId);
}
