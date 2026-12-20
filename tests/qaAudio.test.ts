import test from "node:test";
import assert from "node:assert/strict";
import type { Song } from "../src/audio/musicPlayer.js";

process.env.BEMOL_DB_PATH = ":memory:";
process.env.DISCORD_TOKEN = "dummy-token";
process.env.DISCORD_CLIENT_ID = "123456789012345678";

const {
  normalizeTitle,
  normalizeArtist,
  primaryArtist,
  songKey,
  coreTitle,
  isSameSong,
  findDuplicate,
  splitDuplicates,
  moveInQueue,
} = await import("../src/audio/queueTools.js");
const { PlayHistory, DISLIKE_MS } = await import("../src/audio/history.js");
const { parseTimestamp } = await import("../src/util/time.js");
const { SleepTimer, SLEEP_MAX_MS } = await import("../src/audio/sleepTimer.js");
const { pickAutoplay, youtubeId, autoplaySeeds, planAutoplay } = await import("../src/audio/smartAutoplay.js");
const { clipFadeFilter, directUrlArgs, remoteClipArgs, pipedClipArgs } = await import("../src/audio/socialClipArgs.js");
const { CURATED_STATIONS, findCurated } = await import("../src/audio/radio.js");
const { extractYoutubeUrl, isPlaylistUrl, artworkUrl, streamSong, resolveTracks } = await import("../src/audio/musicPlayer.js");

const song = (overrides: Partial<Song> = {}): Song => ({
  id: "abcdefghijk",
  title: "Artista - Canción (Official Video)",
  author: "Artista - Topic",
  url: "https://www.youtube.com/watch?v=abcdefghijk",
  durationMs: 210_000,
  thumbnail: null,
  requestedBy: { id: "u1", name: "User 1" },
  ...overrides,
});

test("QA queueTools: normalización, deduplicación y moveInQueue", () => {
  assert.equal(normalizeTitle("Canción Bonita (Official Video) | Lyrics"), "cancion bonita");
  assert.equal(normalizeTitle("Mi Tema [Audio Oficial] ft. Alguien"), "mi tema");
  assert.equal(normalizeArtist("Bad Bunny - Topic"), "bad bunny");
  assert.equal(normalizeArtist("ShakiraVEVO"), "shakira");
  assert.equal(primaryArtist({ title: "Soda Stereo - De Música Ligera", author: "Sony Music Records" }), "soda stereo");

  const ytA = song({ id: "12345678901", url: "https://youtu.be/12345678901?si=xyz" });
  const ytB = song({ id: "other", url: "https://www.youtube.com/watch?v=12345678901&feature=share" });
  assert.equal(songKey(ytA), "yt:12345678901");
  assert.equal(songKey(ytB), "yt:12345678901");
  assert.equal(isSameSong(ytA, ytB), true);

  const webA = song({ id: "sc1", url: "https://soundcloud.com/a/b?utm_source=x&si=1" });
  const webB = song({ id: "sc2", url: "https://www.soundcloud.com/a/b/" });
  assert.equal(songKey(webA), songKey(webB));

  // Otra subida del mismo tema.
  const upload1 = song({ id: "id111111111", title: "Daft Punk - One More Time (Official Video)", author: "DaftPunkVEVO" });
  const upload2 = song({ id: "id222222222", title: "One More Time (Audio)", author: "Daft Punk - Topic" });
  assert.equal(coreTitle(upload1), "one more time");
  assert.equal(isSameSong(upload1, upload2), true);

  const queue = [
    song({ id: "q1111111111", title: "Primera", author: "A" }),
    song({ id: "q2222222222", title: "Segunda", author: "B" }),
    song({ id: "q3333333333", title: "Tercera", author: "C" }),
  ];
  assert.deepEqual(findDuplicate(upload1, upload2, queue), { position: 0, inQueue: false });
  assert.deepEqual(findDuplicate(queue[1]!, null, queue), { position: 2, inQueue: true });

  const split = splitDuplicates([upload1, queue[0]!, song({ id: "n1111111111", title: "Nueva", author: "D" }), song({ id: "n1111111111", title: "Nueva", author: "D" })], upload2, queue);
  assert.equal(split.fresh.length, 1);
  assert.equal(split.duplicates.length, 3);

  assert.equal(moveInQueue(queue, 3, 1)?.id, "q3333333333");
  assert.deepEqual(queue.map((s) => s.id), ["q3333333333", "q1111111111", "q2222222222"]);
  assert.equal(moveInQueue(queue, 0, 1), null);
  assert.equal(moveInQueue(queue, 1.5, 1), null);
  assert.equal(moveInQueue(queue, 1, 99)?.id, "q3333333333");
  assert.equal(queue[2]!.id, "q3333333333");
});

test("QA history: límites, paginación, búsqueda y detección de dislikes", () => {
  const history = new PlayHistory(4);
  const s1 = song({ id: "h1111111111", title: "Café Tacvba - Eres", author: "Café Tacvba" });
  const s2 = song({ id: "h2222222222", title: "Saltada Rápida", author: "X" });
  const s3 = song({ id: "h3333333333", title: "Autoplay Tema", author: "Y", requestedBy: { id: "", name: "Autoplay" } });
  const s4 = song({ id: "h4444444444", title: "Saltada Tarde", author: "Z" });
  const s5 = song({ id: "h5555555555", title: "Última", author: "W" });

  history.record(s1, { playedMs: 120_000, skipped: false, endedAt: 1 });
  history.record(s2, { playedMs: DISLIKE_MS - 1, skipped: true, endedAt: 2 });
  history.record(s3, { playedMs: 60_000, skipped: false, endedAt: 3 });
  history.record(s4, { playedMs: DISLIKE_MS + 1000, skipped: true, endedAt: 4 });
  history.record(s5, { playedMs: 200_000, skipped: false, endedAt: 5 });

  assert.equal(history.size, 4); // s1 expulsada
  assert.equal(history.recent(1)[0]!.song.id, "h5555555555");
  assert.equal(history.recent()[1]!.autoplay, false);
  assert.equal(history.recent().find((e) => e.song.id === "h3333333333")?.autoplay, true);
  assert.equal(history.dislikedKeys().has("yt:h2222222222"), true);
  assert.equal(history.dislikedKeys().has("yt:h4444444444"), false);
  assert.equal(history.lastEnjoyed()?.id, "h5555555555");

  const page1 = history.page(1, 2);
  assert.equal(page1.pages, 2);
  assert.equal(page1.items.length, 2);
  assert.equal(history.search("saltada rapida").length, 1);

  history.clear();
  assert.equal(history.size, 0);
});

test("QA parseTimestamp: formatos de tiempo (para dormir)", () => {
  assert.equal(parseTimestamp("1:23"), 83_000);
  assert.equal(parseTimestamp("01:02:03"), 3_723_000);
  assert.equal(parseTimestamp("90"), 90_000);
  assert.equal(parseTimestamp("1m30s"), 90_000);
  assert.equal(parseTimestamp("2 min"), 120_000);
  assert.equal(parseTimestamp("1:60"), null);
  assert.equal(parseTimestamp("abc"), null);
});

test("QA sleepTimer: reloj inyectable, límites, cancelación y fin de canción", () => {
  let now = 1_000_000;
  let fired = 0;
  let nextId = 1;
  const scheduled = new Map<number, { fn: () => void; at: number }>();
  const clock = {
    now: () => now,
    setTimeout: (fn: () => void, ms: number) => {
      const id = nextId++;
      scheduled.set(id, { fn, at: now + ms });
      return id;
    },
    clearTimeout: (handle: unknown) => {
      scheduled.delete(handle as number);
    },
  };

  const timer = new SleepTimer(() => {
    fired += 1;
  }, clock);
  assert.deepEqual(timer.status, { mode: "off" });

  assert.equal(timer.start(100), 1_000);
  assert.equal(timer.start(SLEEP_MAX_MS + 10_000), SLEEP_MAX_MS);
  assert.equal(scheduled.size, 1);
  now += 60_000;
  assert.equal(timer.remainingMs, SLEEP_MAX_MS - 60_000);

  assert.equal(timer.cancel(), true);
  assert.equal(timer.cancel(), false);
  assert.equal(scheduled.size, 0);

  timer.start(5_000);
  const [entry] = [...scheduled.values()];
  entry!.fn();
  assert.equal(fired, 1);
  assert.deepEqual(timer.status, { mode: "off" });

  timer.atEndOfTrack();
  assert.deepEqual(timer.status, { mode: "endOfTrack" });
  assert.equal(timer.takeEndOfTrack(), true);
  assert.equal(timer.takeEndOfTrack(), false);
});

test("QA smartAutoplay: filtros, diversidad de artista y planAutoplay sin red", async () => {
  const history = new PlayHistory();
  const sA = song({ id: "aaaaaaaaaaa", title: "Tema A", author: "Artist A" });
  const sB = song({ id: "bbbbbbbbbbb", title: "Tema B", author: "Artist B" });
  const disliked = song({ id: "ddddddddddd", title: "No me gusta", author: "Artist C" });
  history.record(sA, { playedMs: 180_000, skipped: false });
  history.record(sB, { playedMs: 180_000, skipped: false });
  history.record(disliked, { playedMs: 5_000, skipped: true });

  assert.equal(youtubeId(sA), "aaaaaaaaaaa");
  assert.equal(youtubeId(song({ id: "aaaaaaaaaaa", kind: "soundcloud" })), null);

  const seeds = autoplaySeeds(history, 2);
  assert.deepEqual(seeds.map((s) => s.id), ["bbbbbbbbbbb", "aaaaaaaaaaa"]);

  const candidates = [
    { id: "ddddddddddd", title: "No me gusta", author: "Artist C", url: "https://youtu.be/ddddddddddd", durationMs: 200_000, thumbnail: null },
    { id: "short111111", title: "Muy corta", author: "D", url: "https://youtu.be/short111111", durationMs: 20_000, thumbnail: null },
    { id: "album111111", title: "Best Hits Full Album", author: "D", url: "https://youtu.be/album111111", durationMs: 300_000, thumbnail: null },
    { id: "pick1111111", title: "Uno B", author: "Artist B", url: "https://youtu.be/pick1111111", durationMs: 200_000, thumbnail: null },
    { id: "pick2222222", title: "Dos E", author: "Artist E", url: "https://youtu.be/pick2222222", durationMs: 200_000, thumbnail: null },
    { id: "pick3333333", title: "Tres F", author: "Artist F", url: "https://youtu.be/pick3333333", durationMs: 200_000, thumbnail: null },
  ];
  const picked = pickAutoplay(
    candidates,
    { avoidKeys: new Set(["yt:ddddddddddd"]), avoidSongs: [sA, sB], recentArtists: ["artist b"] },
    2,
  );
  assert.deepEqual(picked.map((p) => p.id), ["pick2222222", "pick3333333"]);

  const planned = await planAutoplay({
    history,
    current: sB,
    queue: [],
    limit: 2,
    fetchMix: async () => candidates,
  });
  assert.equal(planned.length, 2);
});
test("QA socialClipArgs, radio y helpers offline de musicPlayer", async () => {
  assert.match(clipFadeFilter(15_000), /^afade=t=in:st=0:d=0\.60,afade=t=out:st=13\.50:d=1\.50$/);
  const dArgs = directUrlArgs("https://youtu.be/abcdefghijk", "cookies.txt");
  assert.ok(dArgs.includes("--cookies"));
  assert.equal(dArgs[dArgs.length - 1], "https://youtu.be/abcdefghijk");
  const rArgs = remoteClipArgs("https://cdn.example/audio", { offsetMs: 20_000, durationMs: 15_000 });
  assert.ok(rArgs.includes("-ss") && rArgs.includes("20.00") && rArgs.includes("-t") && rArgs.includes("15.00"));
  const pArgs = pipedClipArgs({ offsetMs: 10_000, durationMs: 12_000 });
  assert.ok(pArgs.includes("pipe:0") && pArgs.includes("pipe:1"));

  assert.ok(CURATED_STATIONS.length >= 5);
  assert.equal(new Set(CURATED_STATIONS.map((s) => s.name)).size, CURATED_STATIONS.length);
  for (const st of CURATED_STATIONS) assert.match(st.url, /^https:\/\//);
  assert.equal(findCurated("groove salad")?.name, "Groove Salad");
  assert.equal(findCurated("inexistente"), null);

  assert.equal(extractYoutubeUrl("escucha https://youtu.be/dQw4w9WgXcQ."), "https://youtu.be/dQw4w9WgXcQ");
  assert.equal(isPlaylistUrl("https://www.youtube.com/playlist?list=PL12345"), true);
  assert.equal(isPlaylistUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ"), false);
  assert.equal(artworkUrl(song({ id: "dQw4w9WgXcQ", thumbnail: null })), "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg");

  const stSong = streamSong("https://ice1.somafm.com/groovesalad-128-mp3", { id: "u1", name: "Ana" }, "Groove Salad");
  assert.equal(stSong.kind, "stream");
  assert.equal(stSong.durationMs, 0);

  await assert.rejects(() => resolveTracks("la música", { id: "u1", name: "Ana" }));
});
