import test from "node:test";
import assert from "node:assert/strict";
import { ComponentType, MessageFlags, PermissionFlagsBits } from "discord.js";
import type { GuildPlayer } from "../src/audio/player.js";
import type { Song } from "../src/audio/musicPlayer.js";

process.env.BEMOL_DB_PATH = ":memory:";
process.env.DISCORD_TOKEN = "dummy-token";
process.env.DISCORD_CLIENT_ID = "123456789012345678";

const {
  playerPanel,
  panelNotice,
  idleEmbed,
  farewellEmbed,
  stalePanelEmbed,
  panelMovedEmbed,
  queueEmbed,
  queuePage,
  queuePageCount,
  searchEmbed,
  helpEmbed,
} = await import("../src/discord/embeds.js");
const { editPlayerPanel } = await import("../src/discord/cover.js");
const { CONTROL_IDS, LIB_IDS, playerControls, idleControls, queueControls, searchControls } = await import(
  "../src/discord/controls.js"
);
const { requestIdleEmbed, requestConfirmEmbed } = await import("../src/discord/requestChannel.js");
const { formatDuration, formatDurationWords, progressBar } = await import("../src/util/time.js");
const { statusText, trackLabel } = await import("../src/discord/voiceStatus.js");

const makeSong = (overrides: Partial<Song> = {}): Song => ({
  id: "dQw4w9WgXcQ",
  url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
  title: "Canción de prueba",
  author: "Artista Demo",
  durationMs: 215_000,
  thumbnail: "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
  requestedBy: { id: "111222333444555666", name: "Tester", avatarUrl: "https://example.com/a.png" },
  ...overrides,
});

const makePlayer = (overrides: Record<string, unknown> = {}) => {
  const queue = (overrides.queue as Song[] | undefined) ?? [
    makeSong({ id: "track000001", title: "Pista 1" }),
    makeSong({ id: "track000002", title: "Pista 2" }),
    makeSong({ id: "track000003", title: "Pista 3" }),
    makeSong({ id: "track000004", title: "Pista 4" }),
  ];
  return {
    guildId: "999888777666555444",
    guildName: "Servidor QA",
    current: makeSong(),
    queue,
    history: [],
    loop: "off",
    paused: false,
    volumePercent: 75,
    playbackPositionMs: 42_000,
    queueDurationMs: queue.reduce((sum, s) => sum + s.durationMs, 0),
    isLivePanel: () => true,
    ...overrides,
  } as unknown as GuildPlayer;
};

type JsonNode = {
  type?: number;
  custom_id?: string;
  components?: JsonNode[];
  [key: string]: unknown;
};

function collectCustomIds(node: JsonNode, out: string[] = []): string[] {
  if (typeof node.custom_id === "string") out.push(node.custom_id);
  if (Array.isArray(node.components)) {
    for (const child of node.components) collectCustomIds(child, out);
  }
  return out;
}

function assertValidV2Payload(payload: Record<string, unknown>): JsonNode {
  assert.equal(payload.flags, MessageFlags.IsComponentsV2);
  assert.deepEqual(payload.allowedMentions, { parse: [] });
  assert.ok(!("content" in payload), "Components V2 payload must not include content");
  const components = payload.components as { toJSON: () => JsonNode }[];
  assert.ok(Array.isArray(components) && components.length === 1);
  const root = components[0]!.toJSON();
  assert.equal(root.type, ComponentType.Container);

  const ids = collectCustomIds(root);
  assert.equal(new Set(ids).size, ids.length, `Duplicate custom_id found: ${ids.join(", ")}`);
  for (const id of ids) {
    assert.ok(id.length > 0 && id.length <= 100, `Invalid custom_id length: ${id}`);
  }
  return root;
}

test("QA panel V2: controles únicos, límites Discord y sin embeds/content", () => {
  const payload = playerPanel(makePlayer());
  const root = assertValidV2Payload(payload);
  const rows = (root.components ?? []).filter((c) => c.type === ComponentType.ActionRow);
  assert.deepEqual(rows.map((r) => (r.components ?? []).length), [5, 4]);
  const ids = collectCustomIds(root);
  for (const expected of [
    CONTROL_IDS.previous,
    CONTROL_IDS.pause,
    CONTROL_IDS.skip,
    CONTROL_IDS.shuffle,
    CONTROL_IDS.loop,
    CONTROL_IDS.add,
    CONTROL_IDS.queue,
    LIB_IDS.favToggle,
    CONTROL_IDS.stop,
  ]) {
    assert.ok(ids.includes(expected), `Missing control ${expected}`);
  }
});

test("QA panel V2: botón anterior se desactiva sin historial y se activa con historial", () => {
  const noHist = playerControls({ paused: false, loop: "off", hasPrevious: false });
  const prevOff = noHist[0]!.toJSON().components[0]!;
  assert.equal((prevOff as { disabled?: boolean }).disabled, true);

  const withHist = playerControls({ paused: true, loop: "track", hasPrevious: true });
  const prevOn = withHist[0]!.toJSON().components[0]!;
  assert.equal((prevOn as { disabled?: boolean }).disabled, false);

  const loopTrack = withHist[0]!.toJSON().components[4]!;
  assert.equal((loopTrack as { emoji?: { name?: string } }).emoji?.name, "🔂");
});

test("QA panel V2: estados pausa, directo, reposo y banner attachment vs thumbnail", () => {
  const pausedRoot = assertValidV2Payload(playerPanel(makePlayer({ paused: true })));
  assert.match(JSON.stringify(pausedRoot), /EN PAUSA/);

  const streamRoot = assertValidV2Payload(
    playerPanel(makePlayer({ current: makeSong({ kind: "stream", durationMs: 0, title: "Radio QA" }) })),
  );
  assert.match(JSON.stringify(streamRoot), /RADIO EN DIRECTO/);
  assert.match(JSON.stringify(streamRoot), /Señal en directo/);

  const idleRoot = assertValidV2Payload(playerPanel(makePlayer({ current: null, queue: [] })));
  assert.match(JSON.stringify(idleRoot), /Se acabó la cola/);
  assert.deepEqual(collectCustomIds(idleRoot), [CONTROL_IDS.add]);

  const withBanner = assertValidV2Payload(playerPanel(makePlayer(), "attachment://bemol-dQw4w9WgXcQ.jpg"));
  assert.ok(withBanner.components?.some((c) => c.type === ComponentType.MediaGallery));
  assert.ok(!withBanner.components?.some((c) => c.type === ComponentType.Section));

  const withoutBanner = assertValidV2Payload(playerPanel(makePlayer()));
  assert.ok(withoutBanner.components?.some((c) => c.type === ComponentType.Section));

  const noArt = assertValidV2Payload(
    playerPanel(makePlayer({ current: makeSong({ id: "sc-1", thumbnail: null, kind: "soundcloud" }) })),
  );
  assert.ok(!noArt.components?.some((c) => c.type === ComponentType.Section));
  assert.match(JSON.stringify(noArt), /SoundCloud/);
});

test("QA panel V2: sanitización de menciones, markdown y URLs con <>", () => {
  const nasty = makeSong({
    title: "Track *bold* [link] `code` ~strike~ \\slash @everyone",
    author: "Author @here _ital_",
    url: "https://example.com/song?a=1&b=<evil>",
    requestedBy: { id: "", name: "@everyone" },
  });
  const payload = playerPanel(makePlayer({ current: nasty, queue: [nasty] }));
  const root = assertValidV2Payload(payload);
  const raw = JSON.stringify(root);
  assert.deepEqual(payload.allowedMentions, { parse: [] });
  assert.doesNotMatch(raw, /<evil>/);
  assert.match(raw, /%3Cevil%3E/);
});

test("QA panel V2: panelNotice para todos los avisos y motivos de salida", () => {
  const reasons = ["idle", "empty", "manual", "moved", "disconnected", "shutdown"] as const;
  for (const reason of reasons) {
    const notice = panelNotice(farewellEmbed("Canal Voz", reason));
    assertValidV2Payload(notice);
    assert.deepEqual(notice.attachments, []);
    assert.deepEqual(notice.embeds, []);
    assert.match(JSON.stringify(notice), /Me salí del canal/);
  }
  const stale = panelNotice(stalePanelEmbed());
  assertValidV2Payload(stale);
  assert.deepEqual(stale.embeds, []);
  assert.match(JSON.stringify(stale), /ya no está activo/);

  const moved = panelNotice(panelMovedEmbed("123456"));
  assertValidV2Payload(moved);
  assert.match(JSON.stringify(moved), /<#123456>/);

  const reqIdle = panelNotice(requestIdleEmbed(), true);
  const reqRoot = assertValidV2Payload(reqIdle);
  assert.deepEqual(collectCustomIds(reqRoot), [CONTROL_IDS.add]);

  const idleNoButtons = panelNotice(idleEmbed(), false);
  const idleNoBtnRoot = assertValidV2Payload(idleNoButtons);
  assert.deepEqual(collectCustomIds(idleNoBtnRoot), []);
  assert.deepEqual(idleControls().length, 1);
});

test("QA panel V2: editPlayerPanel reutiliza adjunto existente y degrada sin AttachFiles o stream", async () => {
  const ytPlayer = makePlayer();
  const calls: unknown[] = [];
  const reusedMsg = {
    id: "msg1",
    attachments: [{ name: "bemol2-dQw4w9WgXcQ.jpg", url: "https://cdn.example/bemol-dQw4w9WgXcQ.jpg" }],
    guild: { members: { me: { id: "bot" } } },
    channel: { permissionsFor: () => ({ has: () => true }) },
    edit: async (p: unknown) => {
      calls.push(p);
      return p;
    },
  };
  const reused = (await editPlayerPanel(reusedMsg as never, ytPlayer)) as Record<string, unknown>;
  assert.equal(reused.flags, MessageFlags.IsComponentsV2);
  assert.ok(!("files" in reused));
  assert.match(JSON.stringify(reused), /cdn\.example\/bemol-dQw4w9WgXcQ\.jpg/);

  const noAttachMsg = {
    id: "msg2",
    attachments: [],
    guild: { members: { me: { id: "bot" } } },
    channel: { permissionsFor: (m: unknown) => ({ has: (perm: bigint) => Boolean(m && perm !== PermissionFlagsBits.AttachFiles) }) },
    edit: async (p: unknown) => p,
  };
  const fallback = (await editPlayerPanel(noAttachMsg as never, ytPlayer)) as Record<string, unknown>;
  assert.equal(fallback.flags, MessageFlags.IsComponentsV2);
  assert.ok(!("files" in fallback));
  assert.deepEqual(fallback.embeds, []);

  const streamPlayer = makePlayer({ current: makeSong({ id: "stream-1", kind: "stream", thumbnail: null, durationMs: 0 }) });
  const streamRes = (await editPlayerPanel(noAttachMsg as never, streamPlayer)) as Record<string, unknown>;
  assert.equal(streamRes.flags, MessageFlags.IsComponentsV2);
  assert.match(JSON.stringify(streamRes), /RADIO EN DIRECTO/);
});

test("QA controles de cola: paginación, IDs únicos y límite de 25 opciones", () => {
  const songs = Array.from({ length: 28 }, (_, i) => ({
    position: i + 1,
    song: makeSong({ id: `id-${i}-${"x".repeat(120)}`, title: `Tema ${i + 1} ${"a".repeat(120)}` }),
  }));
  const rowsP1 = queueControls(1, 3, songs.slice(0, 10));
  const idsP1 = rowsP1.flatMap((r) => collectCustomIds(r.toJSON() as JsonNode));
  assert.equal(new Set(idsP1).size, idsP1.length);
  assert.ok(idsP1.includes(`${"bemol:qpage:"}0`));
  assert.ok(idsP1.includes(`${"bemol:qpage:"}info`));
  assert.ok(idsP1.includes(`${"bemol:qpage:"}2`));
  assert.ok(idsP1.includes(LIB_IDS.savePanel), "guardar en playlist vive en la vista de cola");

  // Verifica que el select trunca a 25 opciones y valores/labels <= 100 chars.
  const rowsMany = queueControls(1, 1, songs);
  const selectRow = rowsMany[rowsMany.length - 1]!.toJSON() as { components: { options: { label: string; description: string; value: string }[] }[] };
  const options = selectRow.components[0]!.options;
  assert.equal(options.length, 25);
  for (const opt of options) {
    assert.ok(opt.label.length <= 100);
    assert.ok(opt.description.length <= 100);
    assert.ok(opt.value.length <= 100);
  }
});

test("QA controles de búsqueda: detecta colisión de custom_id si dos IDs comparten prefijo de 60 chars", () => {
  const uniqueSongs = [1, 2, 3, 4, 5].map((n) => makeSong({ id: `unique-${n}` }));
  const rows = searchControls(uniqueSongs);
  const ids = rows.flatMap((r) => collectCustomIds(r.toJSON() as JsonNode));
  assert.equal(new Set(ids).size, 10);

  // Regresión documentada: si dos IDs son idénticos en los primeros 60 caracteres,
  // searchControls generaría custom_id duplicados.
  const sharedPrefix = "https://example.com/audio/" + "a".repeat(40);
  const colliding = [
    makeSong({ id: `${sharedPrefix}/track1.mp3` }),
    makeSong({ id: `${sharedPrefix}/track2.mp3` }),
  ];
  const collidingRows = searchControls(colliding);
  const collidingIds = collidingRows.flatMap((r) => collectCustomIds(r.toJSON() as JsonNode));
  assert.equal(
    new Set(collidingIds).size,
    collidingIds.length,
    `Colisión de custom_id en searchControls para IDs largos con mismo prefijo: ${collidingIds.join(", ")}`,
  );
});

test("QA embeds de apoyo: cola, búsqueda, ayuda y confirmaciones del canal de música", () => {
  const many = Array.from({ length: 12 }, (_, i) => makeSong({ id: `q${i}`, title: `Item ${i + 1}` }));
  const p = makePlayer({ queue: many });
  assert.equal(queuePageCount(p), 2);
  assert.equal(queuePage(p, 1).length, 10);
  assert.equal(queuePage(p, 2).length, 2);
  assert.equal(queuePage(p, 99).length, 2);
  assert.match(queueEmbed(p, 2).data.footer?.text ?? "", /Página 2\/2/);

  const search = searchEmbed([makeSong()], "salsa");
  assert.match(search.data.title ?? "", /salsa/);

  const help = helpEmbed("Bemol");
  assert.ok((help.data.fields?.length ?? 0) >= 6);

  const reqStart = requestConfirmEmbed({ songs: [makeSong()], started: true, pendingCount: 0, position: 0 });
  assert.match(reqStart.data.description ?? "", /Pongo/);
  const reqQueue = requestConfirmEmbed({ songs: [makeSong()], started: false, pendingCount: 0, position: 3 });
  assert.match(reqQueue.data.description ?? "", /#3/);
  const reqList = requestConfirmEmbed({ songs: [makeSong(), makeSong({ id: "b" })], started: false, label: "Mi Lista", pendingCount: 4, position: 2 });
  assert.match(reqList.data.description ?? "", /6 canciones/);
});

test("QA utilidades de tiempo y estado de canal de voz", () => {
  assert.equal(formatDuration(0), "--:--");
  assert.equal(formatDuration(-1000), "--:--");
  assert.equal(formatDuration(Number.NaN), "--:--");
  assert.equal(formatDuration(65_000), "1:05");
  assert.equal(formatDuration(3_723_000), "1:02:03");

  assert.equal(formatDurationWords(0), "0 s");
  assert.equal(formatDurationWords(45_000), "45 s");
  assert.equal(formatDurationWords(180_000), "3 min");
  assert.equal(formatDurationWords(3_900_000), "1 h 05 min");

  assert.equal(progressBar(0, 0), "Duración desconocida");
  assert.match(progressBar(0, 100_000, 10), /^`0:00 ●─{10} 1:40`$/);
  assert.match(progressBar(200_000, 100_000, 10), /^`1:40 ━{10}● 1:40`$/);
  assert.match(progressBar(-5000, 100_000, 10), /^`0:00 ●─{10} 1:40`$/);

  assert.equal(trackLabel(makeSong({ title: "Bad Bunny - Tití Me Preguntó (Official Video)", author: "BadBunnyVEVO" })), "Tití Me Preguntó - Bad Bunny");
  assert.equal(trackLabel(makeSong({ title: "Bohemian Rhapsody - Remastered 2011", author: "Queen" })), "Bohemian Rhapsody - Remastered 2011 - Queen");
  assert.equal(trackLabel(makeSong({ title: "Jaheim - Put That Woman First (Official Music Video) | Warner Records", author: "Warner Records" })), "Put That Woman First - Jaheim");
  assert.equal(trackLabel(makeSong({ title: "Groove Salad", kind: "stream" })), "📻 Groove Salad");
  assert.match(statusText(makeSong({ title: "Tema" }), true), /^⏸ /);
  assert.ok(statusText(makeSong({ title: "x".repeat(800) }), false).length <= 500);
});
