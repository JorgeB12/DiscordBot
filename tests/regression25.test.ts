import test from "node:test";
import assert from "node:assert/strict";
import type { Song } from "../src/audio/musicPlayer.js";
import type { GuildPlayer as GuildPlayerType } from "../src/audio/player.js";

// Bemol 2.5: integración en el reproductor y en los comandos, sin Discord ni red.
process.env.BEMOL_DB_PATH = ":memory:";
process.env.DISCORD_TOKEN = "dummy-token";
process.env.DISCORD_CLIENT_ID = "123456789012345678";

const { GuildPlayer } = await import("../src/audio/player.js");
const { historyFor } = await import("../src/audio/history.js");
const { SleepTimer } = await import("../src/audio/sleepTimer.js");
const { parseIntent, classifyRequest } = await import("../src/discord/intent.js");
const { slashCommands } = await import("../src/discord/handlers.js");
const { AUDIO_COMMAND_NAMES } = await import("../src/discord/audioCommands.js");

let guildSeq = 0;

function song(id: string, title: string, author = "Artista", extra: Partial<Song> = {}): Song {
  return {
    id,
    title,
    author,
    url: `https://www.youtube.com/watch?v=${id}`,
    durationMs: 200_000,
    thumbnail: null,
    requestedBy: { id: "u1", name: "Ana" },
    ...extra,
  } as Song;
}

type Fake = GuildPlayerType & Record<string, unknown> & { calls: string[] };

/** GuildPlayer sin conexión de voz: solo el estado y stubs de lo que toca Discord. */
function fakePlayer(options: { current?: Song | null; queue?: Song[]; status?: string; positionMs?: number } = {}): Fake {
  const self = Object.create(GuildPlayer.prototype) as Fake;
  const calls: string[] = [];
  const status = options.status ?? (options.current ? "playing" : "idle");
  Object.assign(self, {
    calls,
    guildId: `g25-${++guildSeq}`,
    guild: { name: "Servidor" },
    current: options.current ?? null,
    queue: [...(options.queue ?? [])],
    history: [],
    destroyed: false,
    stream: null,
    skipRequested: false,
    stopRequested: false,
    userSkipped: false,
    consecutiveFailures: 0,
    loopMode: "off",
    volume: 0.5,
    skipVotes: new Set(),
    player: {
      state: { status, resource: { playbackDuration: options.positionMs ?? 0 } },
      stop: () => calls.push("player.stop"),
      play: () => calls.push("player.play"),
    },
    refreshPanel: async () => void calls.push("refreshPanel"),
    playNext: async () => void calls.push("playNext"),
    clearIdle: () => undefined,
    armIdle: () => undefined,
    stopPanelLoop: () => undefined,
    syncVoiceStatus: async () => undefined,
    destroy: async (reason: string) => void calls.push(`destroy:${reason}`),
  });
  // Campo de clase que Object.create no inicializa; dispara el onSleep real.
  Object.assign(self, { sleepTimer: new SleepTimer(() => void (self as unknown as { onSleep(): Promise<void> }).onSleep()) });
  return self;
}

test("R25 duplicados: una canción que ya suena o está en cola no se repite", async () => {
  const playing = song("aaaaaaaaaaa", "Daft Punk - One More Time (Official Video)", "DaftPunkVEVO");
  const queued = song("bbbbbbbbbbb", "Otra", "B");
  const player = fakePlayer({ current: playing, queue: [queued] });

  await assert.rejects(player.enqueue([song("ccccccccccc", "One More Time (Audio)", "Daft Punk - Topic")], undefined, { dedupe: true }), /ya está sonando/);
  await assert.rejects(player.enqueue([{ ...queued }], undefined, { dedupe: true }), /ya está en la cola \(posición 1\)/);

  // En un lote solo entran las nuevas y se informa de las descartadas.
  const fresh = song("ddddddddddd", "Nueva", "D");
  const result = await player.enqueue([{ ...queued }, fresh, { ...fresh }], undefined, { dedupe: true });
  assert.deepEqual(result.songs.map((s) => s.id), ["ddddddddddd"]);
  assert.equal(result.duplicates, 2);
  assert.equal(result.started, false);
  assert.deepEqual(player.queue.map((s) => s.id), ["bbbbbbbbbbb", "ddddddddddd"]);

  // Sin dedupe (p. ej. al restaurar una sesión) se respeta todo.
  await player.enqueue([{ ...queued }]);
  assert.equal(player.queue.length, 3);
});

test("R25 reproducir siguiente: entra al principio y sube las que ya estaban en cola", async () => {
  const a = song("aaaaaaaaaaa", "A", "A");
  const b = song("bbbbbbbbbbb", "B", "B");
  const c = song("ccccccccccc", "C", "C");
  const player = fakePlayer({ current: song("zzzzzzzzzzz", "Suena", "Z"), queue: [a, b, c] });

  const fresh = song("nnnnnnnnnnn", "Nueva", "N");
  const result = await player.enqueue([fresh], undefined, { next: true, dedupe: true });
  assert.equal(result.started, false);
  assert.deepEqual(player.queue.map((s) => s.title), ["Nueva", "A", "B", "C"]);

  const moved = await player.enqueue([{ ...c }], undefined, { next: true, dedupe: true });
  assert.equal(moved.moved, 1);
  assert.deepEqual(player.queue.map((s) => s.title), ["C", "Nueva", "A", "B"]);
  assert.equal(player.queue.length, 4, "subir no duplica");
});

test("R25 mover en cola: posiciones base 1, acotadas y con aviso si no existe", () => {
  const player = fakePlayer({ current: song("zzzzzzzzzzz", "Suena"), queue: ["A", "B", "C", "D"].map((t, i) => song(`q${i}qqqqqqqqq`, t, t)) });
  assert.match(player.move(4, 1), /Moví \*\*D\*\* a la posición 1/);
  assert.deepEqual(player.queue.map((s) => s.title), ["D", "A", "B", "C"]);
  assert.match(player.move(1, 99), /posición 4/);
  assert.match(player.move(9, 1), /no existe/);
});

test("R25 historial: registra lo que sonó al acabar, al saltar y al parar; ignora fallos", async () => {
  const first = song("aaaaaaaaaaa", "Primera", "A");
  const player = fakePlayer({ current: first, queue: [song("bbbbbbbbbbb", "Segunda", "B")] });
  const history = historyFor(player.guildId);

  // Termina sola tras sonar entera.
  await (player as unknown as { onTrackEnd(ms: number): Promise<void> }).onTrackEnd(180_000);
  assert.equal(history.size, 1);
  assert.equal(history.recent()[0]!.playedMs, 180_000);
  assert.equal(history.recent()[0]!.skipped, false);

  // Saltada a propósito enseguida: cuenta como "no gustó" para el autoplay.
  player.current = song("ccccccccccc", "Saltada", "C");
  await player.skip();
  await (player as unknown as { onTrackEnd(ms: number): Promise<void> }).onTrackEnd(8_000);
  assert.equal(history.recent()[0]!.skipped, true);
  assert.ok(history.dislikedKeys().has("yt:ccccccccccc"));

  // Un fallo (no sonó) no ensucia el historial.
  player.current = song("ddddddddddd", "Rota", "D");
  await (player as unknown as { onTrackEnd(ms: number): Promise<void> }).onTrackEnd(100);
  assert.equal(history.size, 2);

  // /stop guarda la que sonaba.
  const stopped = fakePlayer({ current: song("eeeeeeeeeee", "Parada", "E"), positionMs: 50_000 });
  assert.match(stopped.stop(), /Paré la música/);
  assert.equal(historyFor(stopped.guildId).recent()[0]!.song.title, "Parada");
  assert.equal(historyFor(stopped.guildId).search("parada").length, 1);
});

test("R25 temporizador: al acabar la canción Bemol se sale en vez de seguir", async () => {
  const player = fakePlayer({ current: song("aaaaaaaaaaa", "Última"), queue: [song("bbbbbbbbbbb", "No sonará")] });
  assert.match(player.sleepAtEndOfTrack(), /al acabar \*\*Última\*\*/);
  assert.match(player.sleepStatus(), /al acabar la canción/);
  await (player as unknown as { onTrackEnd(ms: number): Promise<void> }).onTrackEnd(150_000);
  assert.ok(player.calls.includes("destroy:manual"));
  assert.ok(!player.calls.includes("playNext"));

  const timed = fakePlayer({ current: song("ccccccccccc", "Tema") });
  assert.match(timed.setSleepTimer(20 * 60_000), /20 min/);
  assert.match(timed.sleepStatus(), /Me salgo en/);
  assert.match(timed.cancelSleep(), /cancelado/);
  assert.match(timed.cancelSleep(), /No había/);
});

test("R25 órdenes de texto: historial, dormir, mover y siguiente (sin seek)", () => {
  assert.notEqual(parseIntent("Bemol adelanta 30").type, "seek");
  assert.deepEqual(parseIntent("Bemol dormir 1h30m"), { type: "sleep", action: "set", ms: 90 * 60_000 });
  assert.deepEqual(parseIntent("Bemol historial 2"), { type: "history", page: 2 });
  assert.deepEqual(parseIntent("Bemol dormir 20"), { type: "sleep", action: "set", ms: 20 * 60_000 });
  assert.deepEqual(parseIntent("Bemol dormir al acabar la canción"), { type: "sleep", action: "endOfTrack" });
  assert.deepEqual(parseIntent("Bemol cancela el temporizador"), { type: "sleep", action: "cancel" });
  assert.deepEqual(parseIntent("Bemol mueve 5 a 2"), { type: "move", from: 5, to: 2 });
  assert.deepEqual(parseIntent("Bemol pon a continuación Bohemian Rhapsody"), { type: "playnext", query: "Bohemian Rhapsody" });

  // Lo de 2.0 sigue igual.
  assert.deepEqual(parseIntent("Bemol siguiente"), { type: "skip", count: 1 });
  assert.deepEqual(parseIntent("Bemol pon Despacito"), { type: "play", query: "Despacito" });
  assert.deepEqual(parseIntent("Bemol anterior"), { type: "previous" });
  // En el canal de música, un título normal sigue siendo canción.
  assert.equal(classifyRequest("Sigue así").kind, "song");
  assert.equal(classifyRequest("dormir 20").kind, "command");
});

test("R25 comandos: registrados una vez, sin /seek ni autocompletado en /play, /add y /playnext", () => {
  const names = slashCommands.map((command) => command.name);
  for (const name of ["seek", "adelantar", "retroceder"]) assert.ok(!names.includes(name), `/${name} eliminado`);
  for (const name of ["historial", "dormir", "mover", "playnext"]) {
    assert.equal(names.filter((n) => n === name).length, 1, `/${name} una sola vez`);
    assert.ok(AUDIO_COMMAND_NAMES.has(name));
  }
  assert.equal(new Set(names).size, names.length, "sin nombres repetidos");
  for (const name of ["play", "add", "playnext"]) {
    const command = slashCommands.find((c) => c.name === name)!;
    const option = (command.options ?? []).find((o) => o.name === "cancion") as { autocomplete?: boolean } | undefined;
    assert.ok(option && !option.autocomplete, `/${name} sin autocompletado`);
  }
});

/* ───────── Autoplay y repetir ───────── */

type Internals = { onTrackEnd(ms: number): Promise<void>; playNext(): Promise<void>; autoplayPending: boolean };
const internals = (player: Fake) => player as unknown as Internals;
const auto = (id: string, title: string) => song(id, title, "X", { requestedBy: { id: "", name: "Autoplay" } });
const titles = (player: Fake) => player.queue.map((item) => item.title);

test("Repetir: canción repite al acabar pero deja saltar; cola conserva lo saltado", async () => {
  const track = fakePlayer({ current: song("aaaaaaaaaaa", "A"), queue: [song("bbbbbbbbbbb", "B")] });
  track.setLoop("track");
  await internals(track).onTrackEnd(200_000);
  assert.deepEqual(titles(track), ["A", "B"]);
  track.current = track.queue.shift()!;
  await track.skip();
  await internals(track).onTrackEnd(60_000);
  assert.deepEqual(titles(track), ["B"]);

  const all = fakePlayer({ current: song("aaaaaaaaaaa", "A"), queue: [song("bbbbbbbbbbb", "B"), song("ccccccccccc", "C"), song("ddddddddddd", "D")] });
  all.setLoop("queue");
  await all.skip();
  await internals(all).onTrackEnd(60_000);
  assert.deepEqual(titles(all), ["B", "C", "D", "A"]);

  // "Anterior" devuelve la canción a su sitio, sin dejarla dos veces.
  all.current = all.queue.shift()!;
  await all.previous();
  assert.deepEqual(titles(all), ["A", "B", "C", "D"]);
  await internals(all).onTrackEnd(5_000);

  // Saltar varias de golpe mantiene el orden de la rueda.
  all.current = all.queue.shift()!;
  await all.skip(3);
  await internals(all).onTrackEnd(60_000);
  assert.deepEqual(titles(all), ["D", "A", "B", "C"]);
});

test("Autoplay: lo que pide la gente va delante y al desactivarlo se quita de la cola", async () => {
  const player = fakePlayer({ current: auto("aaaaaaaaaaa", "Auto 1"), queue: [auto("bbbbbbbbbbb", "Auto 2"), auto("ccccccccccc", "Auto 3")] });
  await player.enqueue([song("ddddddddddd", "Pedida 1")]);
  await player.enqueue([song("eeeeeeeeeee", "Pedida 2")]);
  assert.deepEqual(titles(player), ["Pedida 1", "Pedida 2", "Auto 2", "Auto 3"]);
  assert.equal(player.dropAutoplay(), 2);
  assert.deepEqual(titles(player), ["Pedida 1", "Pedida 2"]);
  assert.equal(player.current?.title, "Auto 1");
});

test("Misma canción aunque cambien los espacios del título", async () => {
  const { isSameSong } = await import("../src/audio/queueTools.js");
  assert.ok(isSameSong(song("aaaaaaaaaaa", "SZA - Crybaby (Official Audio)", "SZA"), song("bbbbbbbbbbb", "SZA - Cry Baby", "Letras")));
  assert.ok(!isSameSong(song("aaaaaaaaaaa", "SZA - Crybaby (Remix)", "SZA"), song("bbbbbbbbbbb", "SZA - Cry Baby", "Letras")));
  const { trackParts } = await import("../src/discord/voiceStatus.js");
  assert.deepEqual(trackParts({ title: "Frank Ocean- Ivy (audio)", author: "Cordilia Woolsey" }), { title: "Ivy", artist: "Frank Ocean" });
  assert.equal(trackParts({ title: "Jay-Z - Run", author: "x" }).artist, "Jay-Z");
});

test("Autoplay: saltar enseguida la única canción no lo deja sin saber qué poner", async () => {
  const { planAutoplay } = await import("../src/audio/smartAutoplay.js");
  const { PlayHistory } = await import("../src/audio/history.js");
  const history = new PlayHistory();
  const only = song("aaaaaaaaaaa", "A - Una", "A");
  history.record(only, { playedMs: 8_000, skipped: true });
  const mix = [only, song("bbbbbbbbbbb", "B - Dos", "B"), song("ccccccccccc", "C - Tres", "C")];
  const picks = await planAutoplay({ history, current: null, queue: [], limit: 3, fetchMix: async () => mix });
  assert.deepEqual(picks.map((pick) => pick.id), ["bbbbbbbbbbb", "ccccccccccc"]);

  // Cuenta la última vez: si luego se escucha de verdad, deja de estar descartada.
  assert.equal(history.dislikedKeys().size, 1);
  history.record(only, { playedMs: 90_000, skipped: true });
  assert.equal(history.dislikedKeys().size, 0);
});

test("Autoplay: si alguien pide una canción mientras busca, no la pisa; y Stop lo frena", async () => {
  const { updateGuildSettings } = await import("../src/db/guildSettings.js");
  const playNext = GuildPlayer.prototype["playNext" as keyof typeof GuildPlayer.prototype] as unknown as () => Promise<void>;

  const player = fakePlayer();
  updateGuildSettings(player.guildId, { autoplay: true });
  const searching = playNext.call(player);
  assert.equal(internals(player).autoplayPending, true);
  const requested = song("aaaaaaaaaaa", "Pedida");
  player.current = requested;
  await searching;
  assert.equal(player.current, requested);
  assert.equal(internals(player).autoplayPending, false);

  const stopped = fakePlayer();
  updateGuildSettings(stopped.guildId, { autoplay: true });
  const again = playNext.call(stopped);
  assert.match(stopped.stop(), /Paré la música/);
  await again;
  assert.equal(stopped.current, null);
  assert.equal((stopped as unknown as { stopRequested: boolean }).stopRequested, false);
});
