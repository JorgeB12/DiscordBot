import { EventEmitter } from "node:events";
import type { Song } from "../audio/musicPlayer.js";
import { endParty, getParty, rejectionNotice, type PartySession } from "./socialParty.js";
import { getQuiz } from "./socialQuiz.js";
import { purgeOldPlays, recordListen } from "./socialWrapped.js";
import { purgeBlendInvites } from "../db/socialStore.js";
import { BLEND } from "./socialBlend.js";

/**
 * Puente entre el reproductor y las funciones sociales (Bemol 3.0).
 *
 * `GuildPlayer` llama a estos ganchos en cuatro momentos (al encolar, al empezar
 * y al terminar una canción y al salir del canal). Aquí no hay nada de Discord:
 * lo que haya que avisar en el chat se entrega a quien se registre con
 * `setSocialSink` (lo hace `installSocial` en `social/socialDiscord.ts`). Un fallo social nunca debe
 * cortar la música, así que todo va protegido.
 */

/** Lo mínimo del reproductor que necesitan los ganchos (los tests usan un objeto simple). */
export type SocialPlayerContext = {
  guildId: string;
  queue: Song[];
  /** Personas (no bots) en el canal de voz del bot. */
  listenerIds(): string[];
};

export type PartyEndSummary = NonNullable<ReturnType<typeof endParty>>;

export type SocialSink = {
  /** Aviso corto para el chat de la sesión (p. ej. canciones que la fiesta no dejó entrar). */
  notice?(guildId: string, text: string): void;
  /** Empezó una canción con fiesta activa (para actualizar la tarjeta de reacciones). */
  partyTrack?(guildId: string, party: PartySession, song: Song): void;
  /** La fiesta terminó porque Bemol salió del canal. */
  partyEnded?(guildId: string, summary: PartyEndSummary): void;
  /** Bemol salió del canal con un quiz en marcha. */
  quizAborted?(guildId: string): void;
};

/**
 * Eventos para módulos que prefieren escuchar en vez de registrar un sink
 * (p. ej. `socialQuizRunner`): "sessionEnded" (guildId) cuando Bemol sale del canal.
 */
export const socialEvents = new EventEmitter<{ sessionEnded: [guildId: string] }>();

let sink: SocialSink = {};

export function setSocialSink(next: SocialSink): void {
  sink = next;
}

function safely<T>(label: string, fallback: T, work: () => T): T {
  try {
    return work();
  } catch (error) {
    console.warn(`[social] ${label}:`, error instanceof Error ? error.message : error);
    return fallback;
  }
}

/**
 * Antes de encolar: aplica los límites del modo fiesta y bloquea la cola durante
 * un quiz. Devuelve las canciones que pueden entrar; si no entra ninguna lanza
 * un error con el motivo (el flujo normal de /play lo muestra al usuario).
 */
export function socialFilterEnqueue<T extends Song>(ctx: SocialPlayerContext, songs: T[], now = Date.now()): T[] {
  if (getQuiz(ctx.guildId)) throw new Error("Hay un quiz en marcha: la cola vuelve cuando termine (`/quiz parar`).");
  const party = getParty(ctx.guildId);
  if (!party) return songs;
  const verdict = party.checkRequest(songs, ctx.queue, now);
  const notice = rejectionNotice(verdict.rejected);
  if (!verdict.accepted.length) throw new Error(notice ?? "El modo fiesta no dejó entrar esas canciones.");
  if (notice) safely("notice", undefined, () => sink.notice?.(ctx.guildId, notice));
  return verdict.accepted;
}

/** Después de añadir a la cola: en modo fiesta se reordena por turnos y votos. */
export function socialAfterEnqueue(ctx: SocialPlayerContext): void {
  const party = getParty(ctx.guildId);
  if (!party) return;
  safely("order", undefined, () => party.order(ctx.queue));
}

/** Empezó a sonar una canción. */
export function socialTrackStarted(ctx: SocialPlayerContext, song: Song): void {
  const party = getParty(ctx.guildId);
  if (!party) return;
  safely("trackStarted", undefined, () => {
    party.trackStarted(song);
    sink.partyTrack?.(ctx.guildId, party, song);
  });
}

/**
 * Terminó una canción (por fin, salto o parada). Apunta la escucha en Wrapped
 * solo para quien lo activó y estaba en el canal. Devuelve a cuántos se apuntó.
 */
export function socialTrackEnded(ctx: SocialPlayerContext, song: Song, playedMs: number, now = Date.now()): number {
  return safely("wrapped", 0, () =>
    recordListen({ guildId: ctx.guildId, song, playedMs, listenerIds: ctx.listenerIds(), now }),
  );
}

/** Bemol salió del canal: la fiesta termina (con resumen) y el quiz se aborta. */
export function socialPlayerDestroyed(guildId: string, now = Date.now()): void {
  safely("destroyed", undefined, () => {
    const summary = endParty(guildId, now);
    if (summary) sink.partyEnded?.(guildId, summary);
    if (getQuiz(guildId)) sink.quizAborted?.(guildId);
  });
  safely("sessionEnded", undefined, () => socialEvents.emit("sessionEnded", guildId));
}

/** Tras cualquier otro cambio de la cola (quitar, mezclar, importación en segundo plano…): reordena si hay fiesta. */
export function socialQueueChanged(ctx: Pick<SocialPlayerContext, "guildId" | "queue">): void {
  const party = getParty(ctx.guildId);
  if (!party) return;
  safely("queueChanged", undefined, () => party.order(ctx.queue));
}

/** Si devuelve texto, los comandos que reordenan la cola a mano (/mover, /mezclar) deben responder eso y no tocarla. */
export function socialManualReorderBlocked(guildId: string): string | null {
  if (getQuiz(guildId)) return "Hay un quiz en marcha: la cola vuelve cuando termine (`/quiz parar`).";
  return getParty(guildId)
    ? "🎉 En modo fiesta la cola se ordena sola por turnos. Vota con `/fiesta votar` o termina la fiesta con `/fiesta terminar`."
    : null;
}

/** Limpieza periódica: escuchas de Wrapped caducadas e invitaciones de Blend viejas. */
export function runSocialMaintenance(now = Date.now()): { plays: number; invites: number } {
  return {
    plays: safely("purgeOldPlays", 0, () => purgeOldPlays(now)),
    invites: safely("purgeBlendInvites", 0, () => purgeBlendInvites(now, BLEND.keepResolvedMs)),
  };
}

/** Limpia al momento y luego cada día. Devuelve una función para pararlo. */
export function startSocialMaintenance(intervalMs = 24 * 60 * 60_000): () => void {
  runSocialMaintenance();
  const timer = setInterval(() => runSocialMaintenance(), intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
