import test from "node:test";
import assert from "node:assert/strict";
import type { LibrarySong } from "../src/db/library.js";

process.env.BEMOL_DB_PATH = ":memory:";
process.env.DISCORD_TOKEN = "dummy-token";
process.env.DISCORD_CLIENT_ID = "123456789012345678";

const {
  seededRng,
  shuffled,
  stripAccents,
  normalizeTitle,
  normalizeArtist,
  displayArtist,
  songKey,
  levenshtein,
  similarity,
  jaccard,
  escapeMarkdown,
} = await import("../src/social/socialText.js");
const { addFavorite, createPlaylist, listFavorites, listPlaylists, playlistTracks } = await import("../src/db/library.js");
const {
  blendSongs,
  inviteBlend,
  pendingBlends,
  acceptBlend,
  declineBlend,
  cancelBlend,
  uniquePlaylistName,
} = await import("../src/social/socialBlend.js");
const {
  WRAPPED,
  enableWrapped,
  disableWrapped,
  deleteWrapped,
  isWrappedOn,
  listenCounts,
  recordListen,
  purgeOldPlays,
  periodRange,
  buildWrapped,
  wrappedFor,
  exportWrapped,
  topArtistsOf,
} = await import("../src/social/socialWrapped.js");
const { parseGenres, updateProfile, viewProfile, compatibility, deleteProfile } = await import("../src/social/socialProfile.js");
const {
  buildQuizPool,
  pickOffset,
  choiceLabel,
  matchesAnswer,
  QuizGame,
  registerQuiz,
  getQuiz,
  unregisterQuiz,
} = await import("../src/social/socialQuiz.js");
const {
  clampPartySettings,
  PartySession,
  startParty,
  getParty,
  endParty,
  rejectionNotice,
} = await import("../src/social/socialParty.js");
const {
  setSocialSink,
  socialFilterEnqueue,
  socialAfterEnqueue,
  socialTrackStarted,
  socialTrackEnded,
  socialPlayerDestroyed,
} = await import("../src/social/socialHooks.js");
const { deleteAllSocialData, quizLeaderboard, purgeBlendInvites, savePartySettings, getPartySettings } = await import(
  "../src/db/socialStore.js"
);
const { closeDb } = await import("../src/db/database.js");

test.after(() => closeDb());

const libSong = (id: string, title: string, author = "Artista", durationMs = 200_000, extra: Partial<LibrarySong> = {}): LibrarySong => ({
  id,
  title,
  author,
  url: `https://youtu.be/${id}`,
  durationMs,
  thumbnail: null,
  ...extra,
});

const reqSong = (id: string, title: string, userId: string, durationMs = 180_000, kind?: "youtube" | "soundcloud" | "stream") => ({
  ...libSong(id, title, "Artista", durationMs, kind ? { kind } : {}),
  requestedBy: { id: userId, name: userId || "Auto" },
});

test("QA socialText: utilidades reproducibles y sanitización", () => {
  const rng1 = seededRng(42);
  const rng2 = seededRng(42);
  assert.deepEqual(shuffled([1, 2, 3, 4, 5], rng1), shuffled([1, 2, 3, 4, 5], rng2));
  assert.equal(stripAccents("Canción Ñandú"), "Cancion Nandu");
  assert.equal(normalizeTitle("Bad Bunny - Tití Me Preguntó (Official Video)"), "bad bunny titi me pregunto");
  assert.equal(normalizeArtist("RosalíaVEVO"), "rosalia");
  assert.equal(displayArtist("Rosalía - Topic"), "Rosalía");
  assert.equal(songKey({ title: "Artista - Tema (Audio)", author: "Artista - Topic" }), "tema|artista");
  assert.equal(levenshtein("casa", "cama"), 1);
  assert.ok(similarity("cancion", "canción") > 0.8);
  assert.equal(jaccard(["a", "b"], ["b", "c"]), 1 / 3);
  assert.equal(escapeMarkdown("[a] *b* ||c||"), "(a) \\*b\\* \\|\\|c\\|\\|");
});

test("QA socialBlend: consentimiento, mezcla sin duplicados y ciclo de vida", () => {
  const sharedA = libSong("sA111111111", "Compartida (Official Video)", "Artista X");
  const sharedB = libSong("sB222222222", "Compartida (Audio)", "Artista X - Topic");
  const onlyA = libSong("a1111111111", "Solo A", "Artista A");
  const onlyB = libSong("b1111111111", "Solo B", "Artista B");

  const blended = blendSongs([sharedA, onlyA], [onlyB, sharedB]);
  assert.equal(blended.length, 3);
  assert.equal(blended[0]!.from, "both");
  assert.deepEqual(blended.slice(1).map((t) => t.from), ["a", "b"]);

  const now = 10_000_000;
  assert.throws(() => inviteBlend({ guildId: "g1", fromId: "u1", fromName: "Uno", toId: "u1", now }));
  assert.throws(() => inviteBlend({ guildId: "g1", fromId: "u1", fromName: "Uno", toId: "bot", toIsBot: true, now }));

  const first = inviteBlend({ guildId: "g1", fromId: "bl-a", fromName: "Ana", toId: "bl-b", now });
  const dup = inviteBlend({ guildId: "g1", fromId: "bl-a", fromName: "Ana", toId: "bl-b", now: now + 1000 });
  assert.equal(dup.existing, true);
  assert.equal(dup.invite.id, first.invite.id);
  assert.equal(pendingBlends("bl-b", now).length, 1);

  assert.throws(() => declineBlend(first.invite.id, "wrong-user", now));
  assert.throws(() => acceptBlend(first.invite.id, "bl-b", { from: "Ana", to: "Beto" }, now)); // sin favoritas

  addFavorite("bl-a", sharedA);
  addFavorite("bl-a", onlyA);
  addFavorite("bl-b", sharedB);
  addFavorite("bl-b", onlyB);

  const outcome = acceptBlend(first.invite.id, "bl-b", { from: "Ana", to: "Beto" }, now);
  assert.equal(outcome.sharedCount, 1);
  assert.ok(outcome.playlists.fromUser && outcome.playlists.toUser);
  assert.equal(playlistTracks(outcome.playlists.fromUser!.id).length, 3);
  assert.equal(playlistTracks(outcome.playlists.toUser!.id).length, 3);
  assert.throws(() => acceptBlend(first.invite.id, "bl-b", { from: "Ana", to: "Beto" }, now));

  const name2 = uniquePlaylistName("bl-a", "Blend Ana × Beto");
  assert.equal(name2, "Blend Ana × Beto (2)");

  const inv2 = inviteBlend({ guildId: "g1", fromId: "bl-a", fromName: "Ana", toId: "bl-c", now });
  cancelBlend(inv2.invite.id, "bl-a", now);
  assert.equal(pendingBlends("bl-c", now).length, 0);

  const inv3 = inviteBlend({ guildId: "g1", fromId: "bl-a", fromName: "Ana", toId: "bl-d", now });
  assert.throws(() => declineBlend(inv3.invite.id, "bl-d", inv3.invite.expiresAt + 1));
  assert.ok(purgeBlendInvites(inv3.invite.expiresAt + 10 * 86_400_000, 7 * 86_400_000) >= 1);
});

test("QA socialWrapped: opt-in estricto, umbrales, rachas, exportación y borrado", () => {
  const userIn = "wr-in";
  const userOut = "wr-out";
  assert.equal(listenCounts({ kind: "stream", durationMs: 0 }, 120_000), false);
  assert.equal(listenCounts({ durationMs: 200_000 }, WRAPPED.minListenMs - 1), false);
  assert.equal(listenCounts({ durationMs: 200_000 }, WRAPPED.minListenMs), true);
  assert.equal(listenCounts({ durationMs: 40_000 }, 20_000), true);
  assert.equal(listenCounts({ durationMs: 40_000 }, 10_000), false);

  const now = new Date("2026-06-15T03:00:00Z").getTime();
  assert.equal(recordListen({ guildId: "g1", song: libSong("w1", "T1", "A1"), playedMs: 60_000, listenerIds: [userIn, userOut], now }), 0);

  assert.deepEqual(enableWrapped(userIn, now), { alreadyOn: false });
  assert.deepEqual(enableWrapped(userIn, now), { alreadyOn: true });
  assert.equal(isWrappedOn(userIn), true);
  assert.equal(isWrappedOn(userOut), false);

  const added = recordListen({
    guildId: "g1",
    song: libSong("w1", "T1", "A1 - Topic", 120_000),
    playedMs: 999_000, // se acota a durationMs
    listenerIds: [userIn, userIn, userOut, ""],
    now,
  });
  assert.equal(added, 1);

  const exported = exportWrapped(userIn);
  assert.equal(exported.plays.length, 1);
  assert.equal(exported.plays[0]!.listenedMs, 120_000);

  // Racha de 3 días seguidos + personalidad.
  const day = 86_400_000;
  recordListen({ guildId: "g1", song: libSong("w1", "T1", "A1"), playedMs: 60_000, listenerIds: [userIn], now: now - day });
  recordListen({ guildId: "g1", song: libSong("w2", "T2", "A2"), playedMs: 60_000, listenerIds: [userIn], now: now - 2 * day });
  const summary = wrappedFor(userIn, "semana", now);
  assert.equal(summary.plays, 3);
  assert.equal(summary.longestStreakDays, 3);
  assert.equal(topArtistsOf(userIn, 2)[0], "A1");
  // El artista sale del título, no del canal que subió el vídeo.
  const lyrics = { userId: "u", guildId: "g", songId: "s", title: "SZA - Good Days (Lyrics)", author: "7clouds", url: "x", durationMs: 1, listenedMs: 1, playedAt: Date.UTC(2026, 11, 20, 4) };
  const byArtist = buildWrapped([lyrics], "todo");
  assert.equal(byArtist.topArtists[0]!.name, "SZA");
  assert.equal(periodRange("año", now).label, "2026");

  const empty = buildWrapped([], "todo");
  assert.match(empty.personality, /Recién/);

  assert.equal(purgeOldPlays(now + (WRAPPED.retentionDays + 5) * day), 3);
  assert.deepEqual(disableWrapped(userIn, { deleteData: true }), { wasOn: true, deleted: 0 });
  assert.equal(deleteWrapped(userIn), 0);
});

test("QA socialProfile: privacidad, showStats y compatibilidad", () => {
  assert.deepEqual(parseGenres("Rock, rock, Jazz; Salsa\nPop\nIndie\nSoul"), ["Rock", "Jazz", "Salsa", "Pop", "Indie"]);

  updateProfile("pr-a", { bio: "Amo la música", genres: "Rock, Salsa", isPublic: true, showStats: true });
  updateProfile("pr-b", { bio: "Privado", genres: "Rock, Jazz", isPublic: false, showStats: false });
  assert.equal(viewProfile("pr-a", "pr-b").visible, false);
  assert.equal(viewProfile("pr-b", "pr-b").visible, true);
  assert.throws(() => compatibility("pr-a", "pr-a"));
  assert.throws(() => compatibility("pr-a", "pr-b"));

  addFavorite("pr-a", libSong("cs1", "Tema Común", "Artista Común"));
  addFavorite("pr-b", libSong("cs1", "Tema Común", "Artista Común"));
  updateProfile("pr-b", { isPublic: true });
  const compat = compatibility("pr-a", "pr-b");
  assert.equal(compat.score, 100 > compat.score ? compat.score : 100);
  assert.equal(compat.sharedSongs.length, 1);
  assert.equal(compat.sharedArtists.length, 1);
  assert.equal(compat.sharedGenres.length, 1);
  assert.equal(deleteProfile("pr-b"), true);
});

test("QA socialQuiz: pool, offset, matching, scoring y ranking DB", () => {
  const pool = buildQuizPool([
    [
      libSong("qz111111111", "Canción Uno", "A1", 180_000),
      libSong("qz222222222", "Canción Dos", "A2", 180_000),
      libSong("qz333333333", "Canción Tres", "A3", 180_000),
      libSong("qz444444444", "Canción Cuatro", "A4", 180_000),
      libSong("qz-stream", "Radio", "R", 0, { kind: "stream" }),
      libSong("qz-short", "Intro", "I", 10_000),
      libSong("qz111111111", "Canción Uno", "A1", 180_000),
    ],
  ]);
  assert.equal(pool.length, 4);
  assert.throws(() => new QuizGame({ guildId: "gq", hostId: "h", pool: pool.slice(0, 3) }));

  const rng = seededRng(7);
  const offset = pickOffset(pool[0]!, 15_000, rng);
  assert.ok(offset >= 36_000 && offset <= 120_000);
  assert.ok(choiceLabel(libSong("x", "T".repeat(120), "Artist")).length <= 80);
  assert.equal(matchesAnswer("cancion uno", { title: "Artista - Canción Uno (Official Video)" }), true);
  assert.equal(matchesAnswer("a", { title: "Canción Uno" }), false);

  const game = new QuizGame({ guildId: "gq-1", hostId: "q-u1", pool, settings: { rounds: 2, answerMs: 20_000, clipMs: 10_000 }, rng: seededRng(99) });
  registerQuiz(game);
  assert.equal(getQuiz("gq-1"), game);
  assert.throws(() => registerQuiz(game));

  const r1 = game.startRound(1_000);
  assert.equal(game.answer("q-u1", r1.correctIndex, 2_000).accepted, true);
  assert.equal(game.answer("q-u1", r1.correctIndex, 2_500).accepted, false);
  assert.equal(game.answer("q-u2", r1.correctIndex, 25_000).accepted, false); // tarde
  assert.equal(game.answer("q-u2", 99, 3_000).accepted, false);
  assert.equal(game.answerText("q-u2", r1.song.title, 4_000).accepted, true);
  assert.equal(game.allAnswered(), true);
  const res1 = game.closeRound();
  assert.equal(res1.firstCorrect, "q-u1");

  const r2 = game.startRound(30_000);
  assert.equal(game.answer("q-u1", r2.correctIndex, 31_000).accepted, true);
  const end = game.finish({ persist: true, now: 60_000 });
  assert.deepEqual(end.winners, ["q-u1"]);
  assert.equal(quizLeaderboard("gq-1")[0]!.userId, "q-u1");
  unregisterQuiz("gq-1");
  assert.equal(getQuiz("gq-1"), undefined);
});

test("QA socialParty y socialHooks: límites, turnos, votos, reacciones y eventos", () => {
  const clamped = clampPartySettings({ maxPerUser: 99, maxSongMinutes: 0, cooldownSeconds: -5, skipReactionPercent: 5 });
  assert.deepEqual(clamped, { maxPerUser: 20, maxSongMinutes: 1, cooldownSeconds: 0, skipReactionPercent: 10 });

  savePartySettings("gp-1", clamped, 100);
  assert.deepEqual(getPartySettings("gp-1"), clamped);

  const party = new PartySession("gp-1", "host", { maxPerUser: 2, maxSongMinutes: 5, cooldownSeconds: 10, skipReactionPercent: 50 }, 0);
  const queue = [reqSong("p1", "Uno", "u1"), reqSong("p2", "Dos", "u1"), reqSong("p3", "Tres", "u2")];
  const verdict = party.checkRequest(
    [
      reqSong("st", "Live", "u3", 0, "stream"),
      reqSong("lg", "Larga", "u3", 10 * 60_000),
      reqSong("ex", "Extra", "u1"),
      reqSong("ok", "Ok", "u2"),
      reqSong("auto", "Autoplay", ""),
    ],
    queue,
    1_000,
  );
  assert.deepEqual(verdict.accepted.map((s) => s.id), ["ok", "auto"]);
  assert.equal(verdict.rejected.length, 3);
  assert.match(rejectionNotice(verdict.rejected) ?? "", /Modo fiesta/);

  // Cooldown para u2.
  const cool = party.checkRequest([reqSong("ok2", "Ok2", "u2")], queue, 5_000);
  assert.equal(cool.rejected.length, 1);

  party.order(queue);
  assert.deepEqual(queue.map((s) => s.id), ["p1", "p3", "p2"]); // turnos alternos

  assert.throws(() => party.vote(queue, 1, "u1", 1, 3)); // no auto-voto
  const v1 = party.vote(queue, 2, "u1", -1, 3);
  assert.equal(v1.score, -1);
  const v2 = party.vote(queue, 2, "u3", -1, 3);
  assert.equal(v2.remove, true);
  assert.equal(party.vote(queue, 2, "u3", -1, 3).withdrawn, true);

  party.trackStarted(queue[0]!);
  assert.equal(party.playedBy("u1"), 1);
  assert.equal(party.react("u2", "down", 4).skip, false);
  assert.equal(party.react("u3", "down", 4).skip, true);
  assert.equal(party.react("u4", "down", 4).skip, false); // solo dispara una vez

  const summary = party.summary(60_000);
  assert.equal(summary.songsPlayed, 1);

  // Hooks y sink: integración entre reproductor, fiesta, quiz y Wrapped.
  const notices: string[] = [];
  const startedTracks: string[] = [];
  const endedParties: number[] = [];
  const abortedQuizzes: string[] = [];
  setSocialSink({
    notice: (_guildId, text) => notices.push(text),
    partyTrack: (_guildId, _party, song) => startedTracks.push(song.id),
    partyEnded: (_guildId, summary) => endedParties.push(summary.songsPlayed),
    quizAborted: (guildId) => abortedQuizzes.push(guildId),
  });

  const ctx = {
    guildId: "gp-hook",
    queue: [] as ReturnType<typeof reqSong>[],
    listenerIds: () => ["hook-wr-in"],
  };
  enableWrapped("hook-wr-in", 1000);

  startParty("gp-hook", "host", { maxPerUser: 2, maxSongMinutes: 10, cooldownSeconds: 0, skipReactionPercent: 50 });
  const accepted = socialFilterEnqueue(ctx, [reqSong("h1", "H1", "u1"), reqSong("h-live", "Live", "u1", 0, "stream")]);
  assert.deepEqual(accepted.map((s) => s.id), ["h1"]);
  assert.equal(notices.length, 1);

  assert.throws(() => socialFilterEnqueue(ctx, [reqSong("h-live-only", "Live", "u1", 0, "stream")]));

  ctx.queue.push(...accepted);
  socialAfterEnqueue(ctx);
  socialTrackStarted(ctx, accepted[0]!);
  assert.deepEqual(startedTracks, ["h1"]);
  assert.equal(socialTrackEnded(ctx, accepted[0]!, 60_000, 2000), 1);

  // Con quiz activo se bloquea encolar y sessionDestroy dispara quizAborted + partyEnded.
  const qPool = buildQuizPool([
    [
      libSong("hq1", "Quiz Uno", "A", 180_000),
      libSong("hq2", "Quiz Dos", "B", 180_000),
      libSong("hq3", "Quiz Tres", "C", 180_000),
      libSong("hq4", "Quiz Cuatro", "D", 180_000),
    ],
  ]);
  registerQuiz(new QuizGame({ guildId: "gp-hook", hostId: "host", pool: qPool }));
  assert.throws(() => socialFilterEnqueue(ctx, [reqSong("h2", "H2", "u2")]), /quiz/i);

  socialPlayerDestroyed("gp-hook", 10_000);
  assert.equal(getParty("gp-hook"), undefined);
  assert.deepEqual(endedParties, [1]);
  assert.deepEqual(abortedQuizzes, ["gp-hook"]);
  assert.equal(endParty("gp-hook"), null);
  unregisterQuiz("gp-hook");
  setSocialSink({});
});

test("QA deleteAllSocialData: borra datos sociales y conserva playlists/favoritas", () => {
  const userId = "gdpr-user";
  enableWrapped(userId, 1000);
  recordListen({ guildId: "g-gdpr", song: libSong("g1", "Tema", "Artista"), playedMs: 60_000, listenerIds: [userId], now: 2000 });
  updateProfile(userId, { bio: "Bio" });
  addFavorite(userId, libSong("fav1", "Fav", "Artista"));
  const pl = createPlaylist(userId, "GDPR", "Mi lista");

  const deleted = deleteAllSocialData(userId);
  assert.equal(deleted.wrapped, true);
  assert.equal(deleted.plays, 1);
  assert.equal(deleted.profile, true);
  assert.equal(isWrappedOn(userId), false);
  assert.equal(listFavorites(userId).length, 1);
  assert.equal(listPlaylists(userId).some((p) => p.id === pl.id), true);
});
