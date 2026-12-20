import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { Song } from "../src/audio/musicPlayer.js";

/**
 * Regresión de Bemol 3.0: integración social con el bot (comandos, botones,
 * ganchos del reproductor, permisos y privacidad). Sin Discord real: las
 * interacciones son objetos falsos y la base de datos vive en memoria.
 */

process.env.BEMOL_DB_PATH = ":memory:";
process.env.DISCORD_TOKEN = "dummy-token";
process.env.DISCORD_CLIENT_ID = "123456789012345678";

const { slashCommands } = await import("../src/discord/handlers.js");
const { socialCommands, SOCIAL_COMMAND_NAMES, SOCIAL_IDS } = await import("../src/social/socialCommands.js");
const handlers = await import("../src/social/socialHandlers.js");
const hooks = await import("../src/social/socialHooks.js");
const { getParty, endParty, startParty } = await import("../src/social/socialParty.js");
const { QuizGame, registerQuiz, unregisterQuiz } = await import("../src/social/socialQuiz.js");
const { enableWrapped, exportWrapped } = await import("../src/social/socialWrapped.js");
const { updateProfile } = await import("../src/social/socialProfile.js");
const { inviteBlend } = await import("../src/social/socialBlend.js");
const { addFavorite, listPlaylists } = await import("../src/db/library.js");
const { addDj } = await import("../src/db/guildSettings.js");
const { DEFAULT_PARTY_SETTINGS, getProfile } = await import("../src/db/socialStore.js");
const { closeDb } = await import("../src/db/database.js");

test.after(() => closeDb());

/* ───────────── Dobles de prueba ───────────── */

const song = (id: string, requester: string, durationMs = 180_000, extra: Partial<Song> = {}): Song => ({
  id,
  title: `Canción ${id}`,
  url: `https://youtu.be/${id}`,
  durationMs,
  thumbnail: null,
  author: "Artista",
  requestedBy: { id: requester, name: requester || "Autoplay" },
  ...extra,
});

function fakeMember(id: string, guildId: string, options: { admin?: boolean; voiceChannelId?: string | null } = {}) {
  return {
    id,
    displayName: `user-${id}`,
    voice: { channel: null, channelId: options.voiceChannelId ?? null },
    permissions: { has: () => Boolean(options.admin) },
    guild: { id: guildId, members: { fetch: async () => null } },
  };
}

type Captured = { replies: any[]; updates: any[]; followUps: any[] };

function fakeInteraction(
  member: ReturnType<typeof fakeMember>,
  command: { name?: string; sub?: string; options?: Record<string, unknown>; customId?: string },
) {
  const captured: Captured = { replies: [], updates: [], followUps: [] };
  const opt = command.options ?? {};
  const interaction = {
    commandName: command.name,
    customId: command.customId,
    guild: member.guild,
    member,
    user: { id: member.id, username: member.displayName, displayName: member.displayName, bot: false },
    channel: null,
    deferred: false,
    replied: false,
    options: {
      getSubcommand: () => command.sub,
      getString: (key: string) => (opt[key] as string | undefined) ?? null,
      getBoolean: (key: string) => (opt[key] as boolean | undefined) ?? null,
      getInteger: (key: string) => (opt[key] as number | undefined) ?? null,
      getUser: (key: string) => (opt[key] as object | undefined) ?? null,
      getFocused: () => opt.focused ?? "",
    },
    async reply(payload: unknown) {
      interaction.replied = true;
      captured.replies.push(payload);
    },
    async followUp(payload: unknown) {
      captured.followUps.push(payload);
    },
    async update(payload: unknown) {
      captured.updates.push(payload);
    },
    async deferReply() {
      interaction.deferred = true;
    },
    async editReply(payload: unknown) {
      captured.replies.push(payload);
    },
    async fetchReply() {
      return null;
    },
    async respond(choices: unknown) {
      captured.replies.push(choices);
    },
  };
  return { interaction: interaction as any, captured };
}

const text = (payload: any): string => JSON.stringify(payload);
const EPHEMERAL = 64;

/* ───────────── Registro de comandos ───────────── */

test("R30 comandos: sociales registrados una vez, sin choques de nombre y JSON válido", () => {
  const names = slashCommands.map((command) => command.name);
  assert.equal(new Set(names).size, names.length, `nombres duplicados: ${names.filter((n, i) => names.indexOf(n) !== i)}`);
  for (const name of SOCIAL_COMMAND_NAMES) assert.equal(names.filter((n) => n === name).length, 1, name);
  assert.deepEqual([...SOCIAL_COMMAND_NAMES].sort(), ["blend", "fiesta", "misdatos", "perfil", "quiz", "wrapped"]);
  for (const command of socialCommands) {
    const json = command.toJSON();
    assert.ok(json.description.length <= 100);
    for (const option of json.options ?? []) assert.ok(option.description.length <= 100, `${json.name}/${option.name}`);
  }
  // Todos los botones sociales comparten el prefijo que enruta handlers.ts.
  for (const id of Object.values(SOCIAL_IDS)) assert.ok(id.startsWith("soc:"), id);
});

test("R30 cableado: player.ts, handlers.ts e index.ts llaman a los ganchos sociales", () => {
  const player = readFileSync(new URL("../src/audio/player.ts", import.meta.url), "utf8");
  for (const hook of ["socialFilterEnqueue", "socialAfterEnqueue", "socialTrackStarted", "socialTrackEnded", "socialPlayerDestroyed", "socialQueueChanged", "playOverlay"]) {
    assert.match(player, new RegExp(`${hook}\\(`), hook);
  }
  const handlersSrc = readFileSync(new URL("../src/discord/handlers.ts", import.meta.url), "utf8");
  assert.equal(handlersSrc.match(/\.\.\.socialCommands/g)?.length, 1);
  assert.match(handlersSrc, /handleSocialSlash\(interaction\)/);
  assert.match(handlersSrc, /handleSocialComponent\(interaction\)/);
  assert.match(handlersSrc, /handleSocialAutocomplete\(interaction\)/);
  const index = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  assert.equal(index.match(/initSocial\(/g)?.length, 1);
});

/* ───────────── Ganchos del reproductor ───────────── */

test("R30 ganchos: fiesta filtra, reordena por turnos y avisa; quiz bloquea la cola", () => {
  const guildId = "g-hooks";
  const notices: string[] = [];
  hooks.setSocialSink({ notice: (_guild, message) => notices.push(message) });
  const queue: Song[] = [];
  const ctx = { guildId, queue, listenerIds: () => ["a", "b"] };

  // Sin fiesta ni quiz no se toca nada.
  assert.deepEqual(hooks.socialFilterEnqueue(ctx, [song("x", "a")]).map((s) => s.id), ["x"]);

  startParty(guildId, "host", { ...DEFAULT_PARTY_SETTINGS, maxPerUser: 2, cooldownSeconds: 0 }, queue, 0);
  const accepted = hooks.socialFilterEnqueue(ctx, [song("a1", "a"), song("a2", "a"), song("a3", "a"), song("live", "a", 0, { kind: "stream" })], 1_000);
  assert.deepEqual(accepted.map((s) => s.id), ["a1", "a2"]);
  assert.equal(notices.length, 1);
  queue.push(...accepted);
  queue.push(song("b1", "b"));
  hooks.socialAfterEnqueue(ctx);
  assert.deepEqual(queue.map((s) => s.id), ["a1", "b1", "a2"], "turnos alternos");
  assert.throws(() => hooks.socialFilterEnqueue(ctx, [song("a4", "a", 99 * 60_000)], 2_000), /Modo fiesta/);

  const card: string[] = [];
  hooks.setSocialSink({ partyTrack: (_g, _p, s) => card.push(s.id), partyEnded: () => card.push("end") });
  hooks.socialTrackStarted(ctx, queue.shift()!);
  assert.equal(getParty(guildId)?.playedBy("a"), 1);
  let ended = "";
  const listener = (id: string) => (ended = id);
  hooks.socialEvents.on("sessionEnded", listener);
  hooks.socialPlayerDestroyed(guildId);
  hooks.socialEvents.off("sessionEnded", listener);
  assert.deepEqual(card, ["a1", "end"]);
  assert.equal(ended, guildId);
  assert.equal(getParty(guildId), undefined);

  const pool = ["q1", "q2", "q3", "q4"].map((id) => ({ ...song(id, "a"), title: `Tema ${id}` }));
  registerQuiz(new QuizGame({ guildId, hostId: "a", pool }));
  try {
    assert.throws(() => hooks.socialFilterEnqueue(ctx, [song("y", "a")]), /quiz/);
    assert.match(hooks.socialManualReorderBlocked(guildId) ?? "", /quiz/);
  } finally {
    unregisterQuiz(guildId);
  }
  hooks.setSocialSink({});
});

test("R30 Wrapped vía gancho: solo oyentes con opt-in y escuchas largas", () => {
  enableWrapped("w-on", 0);
  const ctx = { guildId: "g-w", queue: [], listenerIds: () => ["w-on", "w-off", "w-on"] };
  assert.equal(hooks.socialTrackEnded(ctx, song("s1", "w-off"), 45_000, 10), 1);
  assert.equal(hooks.socialTrackEnded(ctx, song("s2", "w-off"), 5_000, 20), 0, "salto rápido");
  assert.equal(hooks.socialTrackEnded(ctx, song("s3", "w-off", 0, { kind: "stream" }), 600_000, 30), 0, "radio");
  assert.equal(exportWrapped("w-on").plays.length, 1);
  assert.equal(exportWrapped("w-off").plays.length, 0);
  // Un fallo de la base de datos nunca rompe la reproducción.
  const broken = { guildId: "g-w", queue: [], listenerIds: () => { throw new Error("boom"); } };
  assert.equal(hooks.socialTrackEnded(broken, song("s4", "x"), 60_000), 0);
});

/* ───────────── Permisos y privacidad en los comandos ───────────── */

test("R30 botones: ignora ids ajenos y solo la persona invitada acepta un Blend", async () => {
  const other = fakeInteraction(fakeMember("u1", "g-b"), { customId: "lib:fav:toggle" });
  assert.equal(await handlers.handleSocialComponent(other.interaction), false);

  addFavorite("inv-from", { ...song("f1", "inv-from") } as never);
  addFavorite("inv-to", { ...song("f2", "inv-to") } as never);
  const { invite } = inviteBlend({ guildId: "g-b", fromId: "inv-from", fromName: "Ana", toId: "inv-to" });

  const intruder = fakeInteraction(fakeMember("intruso", "g-b"), { customId: `${SOCIAL_IDS.blendAccept}${invite.id}` });
  assert.equal(await handlers.handleSocialComponent(intruder.interaction), true);
  assert.match(text(intruder.captured.followUps.concat(intruder.captured.replies)), /no es para ti/);
  assert.equal(listPlaylists("intruso").length, 0);

  const invited = fakeInteraction(fakeMember("inv-to", "g-b"), { customId: `${SOCIAL_IDS.blendAccept}${invite.id}` });
  await handlers.handleSocialComponent(invited.interaction);
  assert.match(text(invited.captured.updates), /Blend listo/);
  assert.equal(listPlaylists("inv-to").length, 1);
  assert.equal(listPlaylists("inv-from").length, 1);
});

test("R30 /blend invitar: menciona solo a la persona invitada", async () => {
  const { interaction, captured } = fakeInteraction(fakeMember("m-from", "g-b2"), {
    name: "blend",
    sub: "invitar",
    options: { usuario: { id: "m-to", bot: false } },
  });
  await handlers.handleSocialSlash(interaction);
  assert.deepEqual(captured.replies[0].allowedMentions, { users: ["m-to"] });

  const bot = fakeInteraction(fakeMember("m-from", "g-b2"), { name: "blend", sub: "invitar", options: { usuario: { id: "robot", bot: true } } });
  await handlers.handleSocialSlash(bot.interaction);
  assert.match(text(bot.captured.replies), /bots/);
});

test("R30 /wrapped y /misdatos: efímero por defecto y borrado con confirmación propia", async () => {
  enableWrapped("priv", 0);
  hooks.socialTrackEnded({ guildId: "g-p", queue: [], listenerIds: () => ["priv"] }, song("p1", "priv"), 60_000);

  const view = fakeInteraction(fakeMember("priv", "g-p"), { name: "wrapped", sub: "ver", options: { periodo: "todo" } });
  await handlers.handleSocialSlash(view.interaction);
  assert.equal(view.captured.replies[0].flags, EPHEMERAL);

  const shared = fakeInteraction(fakeMember("priv", "g-p"), { name: "wrapped", sub: "ver", options: { periodo: "todo", publico: true } });
  await handlers.handleSocialSlash(shared.interaction);
  assert.equal(shared.captured.replies[0].flags, undefined);

  const ask = fakeInteraction(fakeMember("priv", "g-p"), { name: "wrapped", sub: "borrar" });
  await handlers.handleSocialSlash(ask.interaction);
  assert.equal(ask.captured.replies[0].flags, EPHEMERAL);
  assert.equal(exportWrapped("priv").plays.length, 1, "pedir el borrado no borra");

  const cancel = fakeInteraction(fakeMember("priv", "g-p"), { customId: SOCIAL_IDS.wrappedDeleteCancel });
  await handlers.handleSocialComponent(cancel.interaction);
  assert.equal(exportWrapped("priv").plays.length, 1);

  const confirm = fakeInteraction(fakeMember("priv", "g-p"), { customId: SOCIAL_IDS.wrappedDeleteConfirm });
  await handlers.handleSocialComponent(confirm.interaction);
  assert.equal(exportWrapped("priv").plays.length, 0);
  assert.equal(exportWrapped("priv").optedInAt, null);

  updateProfile("priv", { bio: "hola" });
  const wipe = fakeInteraction(fakeMember("priv", "g-p"), { customId: SOCIAL_IDS.dataDeleteConfirm });
  await handlers.handleSocialComponent(wipe.interaction);
  assert.equal(getProfile("priv"), null);
  assert.match(text(wipe.captured.updates), /playlists y favoritas siguen intactas/);
});

test("R30 perfiles: privado invisible para otros, visible para su dueño", () => {
  updateProfile("secreto", { bio: "mi bio secreta", isPublic: false });
  assert.match(text(handlers.profileEmbed("otro", "secreto", "S").toJSON()), /privado/);
  assert.doesNotMatch(text(handlers.profileEmbed("otro", "secreto", "S").toJSON()), /secreta/);
  assert.match(text(handlers.profileEmbed("secreto", "secreto", "S").toJSON()), /secreta/);
});

test("R30 /fiesta: iniciar y reglas exigen DJ; votar exige estar en el canal", async () => {
  addDj("g-f", "dj");
  for (const sub of ["iniciar", "reglas", "terminar"]) {
    const { interaction, captured } = fakeInteraction(fakeMember("pleb", "g-f"), { name: "fiesta", sub });
    await handlers.handleSocialSlash(interaction);
    assert.match(text(captured.replies), /DJ/, sub);
  }
  assert.equal(getParty("g-f"), undefined);

  startParty("g-f", "dj", DEFAULT_PARTY_SETTINGS);
  try {
    const vote = fakeInteraction(fakeMember("pleb", "g-f"), { name: "fiesta", sub: "votar", options: { posicion: 1, voto: "up" } });
    await handlers.handleSocialSlash(vote.interaction);
    assert.match(text(vote.captured.replies), /canal de voz/);
  } finally {
    endParty("g-f");
  }
});

test("R30 autocompletado de /quiz: solo playlists propias", async () => {
  const { createPlaylist } = await import("../src/db/library.js");
  createPlaylist("dueño", "Dueño", "Mis éxitos");
  createPlaylist("ajeno", "Ajeno", "Secreta ajena");
  const { interaction, captured } = fakeInteraction(fakeMember("dueño", "g-q"), { options: { focused: "" } });
  await handlers.handleSocialAutocomplete(interaction);
  assert.deepEqual(captured.replies[0], [{ name: "Mis éxitos", value: "Mis éxitos" }]);
});

test("R30 initSocial: idempotente (sink, oyente y limpieza una sola vez)", () => {
  const fakeClient = { channels: { fetch: async () => null } } as never;
  const before = hooks.socialEvents.listenerCount("sessionEnded");
  handlers.initSocial(fakeClient);
  handlers.initSocial(fakeClient);
  assert.equal(hooks.socialEvents.listenerCount("sessionEnded"), before + 1);
  hooks.setSocialSink({});
});

/* ───────────── Permisos del quiz y escucha cortada (Wrapped) ───────────── */

test("R30 quiz: un no-DJ fuera del canal de voz no puede empezar, cancelar ni parar un quiz ajeno", async () => {
  const { canControlQuiz, stopQuiz } = await import("../src/social/socialQuizRunner.js");
  addDj("g-quizperm", "dj");
  const voice = { id: "vc-1", members: { filter: () => new Map([["pleb", { id: "pleb" }]]) } };
  const outside = fakeMember("pleb", "g-quizperm") as any;
  assert.equal(canControlQuiz(outside, "host"), false, "fuera de voz no cuenta como 'solo con el bot'");
  assert.equal(canControlQuiz(fakeMember("host", "g-quizperm") as any, "host"), true, "anfitrión");
  assert.equal(canControlQuiz(fakeMember("dj", "g-quizperm") as any, "host"), true, "DJ");
  assert.equal(canControlQuiz(fakeMember("admin", "g-quizperm", { admin: true }) as any, "host"), true, "admin");
  const alone = { ...fakeMember("pleb", "g-quizperm", { voiceChannelId: "vc-1" }), voice: { channel: voice, channelId: "vc-1" } } as any;
  assert.equal(canControlQuiz(alone, "host"), true, "solo en el canal del quiz");

  const pool = ["k1", "k2", "k3", "k4"].map((id) => ({ ...song(id, "host"), title: `Tema ${id}` }));
  registerQuiz(new QuizGame({ guildId: "g-quizperm", hostId: "host", pool }));
  try {
    const { interaction, captured } = fakeInteraction(fakeMember("pleb", "g-quizperm"), { name: "quiz", sub: "parar" });
    await stopQuiz(interaction, interaction.member);
    assert.match(text(captured.replies), /Solo quien empezó el quiz o un DJ/);
  } finally {
    unregisterQuiz("g-quizperm");
  }
});

test("R30 Wrapped: la canción cortada por /stop o al salir se apunta una vez", async () => {
  const { GuildPlayer } = await import("../src/audio/player.js");
  const record = (GuildPlayer.prototype as any).recordSocialCutoff as (this: unknown) => void;
  enableWrapped("cut-on", 0);
  const fake = (status: string, playbackDuration: number, current: Song | null) => ({
    current,
    player: { state: { status, resource: { playbackDuration } } },
    socialContext: () => ({ guildId: "g-cut", queue: [], listenerIds: () => ["cut-on", "cut-off"] }),
  });
  record.call(fake("playing", 95_000, song("cut1", "x")));
  record.call(fake("playing", 4_000, song("cut2", "x"))); // demasiado corta
  record.call(fake("idle", 95_000, song("cut3", "x"))); // ya terminó: la apunta onTrackEnd
  record.call(fake("playing", 95_000, null));
  assert.deepEqual(exportWrapped("cut-on").plays.map((play) => play.songId), ["cut1"]);
  assert.equal(exportWrapped("cut-off").plays.length, 0);

  // stop() y destroy() la apuntan antes de vaciar `current` (después onTrackEnd ya no la ve: sin dobles).
  const src = readFileSync(new URL("../src/audio/player.ts", import.meta.url), "utf8");
  for (const name of ["  stop(): string {", "  async destroy("]) {
    const body = src.slice(src.indexOf(name), src.indexOf(name) + 1500);
    const cutoff = body.indexOf("this.recordSocialCutoff()");
    assert.ok(cutoff > 0 && cutoff < body.indexOf("this.current = null"), name);
  }
});

test("R30 quiz: distingue un fragmento con audio de uno vacío y no se come los datos", async () => {
  const { PassThrough } = await import("node:stream");
  const { hasAudio } = await import("../src/audio/socialQuizClip.js");
  const good = new PassThrough();
  setTimeout(() => good.end(Buffer.from("audio")), 5);
  assert.equal(await hasAudio(good), true);
  const chunks: Buffer[] = [];
  for await (const chunk of good) chunks.push(chunk as Buffer);
  assert.equal(Buffer.concat(chunks).toString(), "audio");

  const empty = new PassThrough();
  setTimeout(() => empty.end(), 5);
  assert.equal(await hasAudio(empty), false);
  assert.equal(await hasAudio(new PassThrough(), 20), false);
});
