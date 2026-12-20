import { LIMITS, addTracks, createPlaylist, findPlaylist, listFavorites, type LibrarySong, type Playlist } from "../db/library.js";
import {
  findPendingInvite,
  getBlendInvite,
  insertBlendInvite,
  pendingInvitesFor,
  purgeBlendInvites,
  setBlendStatus,
  type BlendInvite,
} from "../db/socialStore.js";
import { songKey } from "./socialText.js";

/**
 * Blend: mezcla las favoritas de dos personas en una playlist. Nadie ve ni usa
 * las favoritas de otro sin que lo acepte: quien recibe la invitación decide.
 */

export const BLEND = {
  inviteTtlMs: 24 * 60 * 60_000,
  /** Las invitaciones resueltas o caducadas se borran pasado este tiempo. */
  keepResolvedMs: 7 * 24 * 60 * 60_000,
  maxTracks: 100,
};

export type BlendTrack = LibrarySong & { from: "both" | "a" | "b" };

/**
 * Primero las que comparten (en el orden en que las guardaron), luego
 * alternando una de cada persona. Sin duplicados aunque estén subidas con otro id.
 */
export function blendSongs(a: LibrarySong[], b: LibrarySong[], max = BLEND.maxTracks): BlendTrack[] {
  const keysB = new Map(b.map((song, index) => [songKey(song), index]));
  const idsB = new Map(b.map((song, index) => [song.id, index]));
  const shared: { song: LibrarySong; rank: number }[] = [];
  const sharedB = new Set<number>();
  const onlyA: LibrarySong[] = [];

  a.forEach((song, index) => {
    const match = idsB.get(song.id) ?? keysB.get(songKey(song));
    if (match !== undefined && !sharedB.has(match)) {
      sharedB.add(match);
      shared.push({ song, rank: Math.min(index, match) });
    } else if (match === undefined) {
      onlyA.push(song);
    }
  });
  const onlyB = b.filter((_, index) => !sharedB.has(index));

  const result: BlendTrack[] = [];
  const seen = new Set<string>();
  const push = (song: LibrarySong, from: BlendTrack["from"]) => {
    const key = songKey(song);
    if (seen.has(song.id) || seen.has(key) || result.length >= max) return;
    seen.add(song.id);
    seen.add(key);
    result.push({ ...song, from });
  };

  shared.sort((x, y) => x.rank - y.rank).forEach(({ song }) => push(song, "both"));
  for (let i = 0; i < Math.max(onlyA.length, onlyB.length) && result.length < max; i++) {
    if (onlyA[i]) push(onlyA[i]!, "a");
    if (onlyB[i]) push(onlyB[i]!, "b");
  }
  return result;
}

export function inviteBlend(input: { guildId: string; fromId: string; fromName: string; toId: string; toIsBot?: boolean; now?: number }): {
  invite: BlendInvite;
  existing: boolean;
} {
  const now = input.now ?? Date.now();
  if (input.toId === input.fromId) throw new Error("No puedes hacer un Blend contigo mismo.");
  if (input.toIsBot) throw new Error("Los bots no tienen favoritas.");
  purgeBlendInvites(now, BLEND.keepResolvedMs);
  const pending = findPendingInvite(input.fromId, input.toId, now);
  if (pending) return { invite: pending, existing: true };
  const invite = insertBlendInvite({
    guildId: input.guildId,
    fromId: input.fromId,
    fromName: input.fromName.slice(0, 40),
    toId: input.toId,
    createdAt: now,
    expiresAt: now + BLEND.inviteTtlMs,
  });
  return { invite, existing: false };
}

export function pendingBlends(userId: string, now = Date.now()): BlendInvite[] {
  return pendingInvitesFor(userId, now);
}

export type BlendOutcome = {
  invite: BlendInvite;
  tracks: BlendTrack[];
  sharedCount: number;
  /** Playlist creada para cada persona (null si no se pudo, con el motivo en `errors`). */
  playlists: { fromUser: Playlist | null; toUser: Playlist | null };
  errors: string[];
};

function openInvite(inviteId: number, userId: string, now: number): BlendInvite {
  const invite = getBlendInvite(inviteId);
  if (!invite) throw new Error("Esa invitación ya no existe.");
  if (invite.toId !== userId) throw new Error("Esta invitación no es para ti.");
  if (invite.status !== "pending") throw new Error("Esta invitación ya se respondió.");
  if (invite.expiresAt <= now) {
    setBlendStatus(invite.id, "expired", now);
    throw new Error("Esta invitación caducó. Pide otra con `/blend invitar`.");
  }
  return invite;
}

export function declineBlend(inviteId: number, userId: string, now = Date.now()): BlendInvite {
  const invite = openInvite(inviteId, userId, now);
  setBlendStatus(invite.id, "declined", now);
  return { ...invite, status: "declined", resolvedAt: now };
}

export function cancelBlend(inviteId: number, userId: string, now = Date.now()): BlendInvite {
  const invite = getBlendInvite(inviteId);
  if (!invite || invite.fromId !== userId || invite.status !== "pending") throw new Error("No tienes esa invitación pendiente.");
  setBlendStatus(invite.id, "cancelled", now);
  return { ...invite, status: "cancelled", resolvedAt: now };
}

/** Acepta: mezcla las favoritas de ambos y guarda la playlist en la biblioteca de cada uno. */
export function acceptBlend(inviteId: number, userId: string, names: { from: string; to: string }, now = Date.now()): BlendOutcome {
  const invite = openInvite(inviteId, userId, now);
  const favoritesA = listFavorites(invite.fromId);
  const favoritesB = listFavorites(invite.toId);
  if (!favoritesA.length && !favoritesB.length) {
    throw new Error("Ninguno de los dos tiene favoritas todavía. Guardad algunas con `/like` y volved a intentarlo.");
  }
  setBlendStatus(invite.id, "accepted", now);

  const tracks = blendSongs(favoritesA, favoritesB);
  const base = `Blend ${names.from} × ${names.to}`;
  const errors: string[] = [];
  const save = (ownerId: string, ownerName: string): Playlist | null => {
    try {
      const playlist = createPlaylist(ownerId, ownerName, uniquePlaylistName(ownerId, base));
      addTracks(playlist.id, tracks.map(({ from: _from, ...song }) => song));
      return findPlaylist(ownerId, playlist.name);
    } catch (error) {
      errors.push(`<@${ownerId}>: ${error instanceof Error ? error.message : "no pude crear la playlist."}`);
      return null;
    }
  };

  return {
    invite: { ...invite, status: "accepted", resolvedAt: now },
    tracks,
    sharedCount: tracks.filter((track) => track.from === "both").length,
    playlists: { fromUser: save(invite.fromId, names.from), toUser: save(invite.toId, names.to) },
    errors,
  };
}

export function uniquePlaylistName(ownerId: string, base: string): string {
  const clean = base.trim().slice(0, LIMITS.nameLength);
  if (!findPlaylist(ownerId, clean)) return clean;
  for (let n = 2; n < 100; n++) {
    const suffix = ` (${n})`;
    const candidate = `${clean.slice(0, LIMITS.nameLength - suffix.length)}${suffix}`;
    if (!findPlaylist(ownerId, candidate)) return candidate;
  }
  return `${clean.slice(0, LIMITS.nameLength - 14)} ${Date.now()}`;
}
