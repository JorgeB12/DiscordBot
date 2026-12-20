import test from "node:test";
import assert from "node:assert/strict";
import { ApplicationCommandType, InteractionContextType, MessageFlags, PermissionFlagsBits } from "discord.js";
import type { GuildMember, VoiceBasedChannel } from "discord.js";

process.env.BEMOL_DB_PATH = ":memory:";
process.env.DISCORD_TOKEN = "dummy-token";
process.env.DISCORD_CLIENT_ID = "123456789012345678";

const { slashCommands, handleInteraction } = await import("../src/discord/handlers.js");
const { isAdmin, isDj, listeners, can, denialMessage } = await import("../src/discord/permissions.js");
const { parseIntent, classifyRequest } = await import("../src/discord/intent.js");
const { matchesWakeWord, stripWakeWord } = await import("../src/config.js");
const {
  addDj,
  removeDj,
  clearDjs,
  getDjs,
  getGuildSettings,
  updateGuildSettings,
  effectiveVolume,
  effectiveIdleLeaveMs,
  effectiveEmptyLeaveMs,
  listMusicChannelGuilds,
} = await import("../src/db/guildSettings.js");
const { saveSession, loadSessions, deleteSession } = await import("../src/db/sessions.js");
const {
  createPlaylist,
  findPlaylist,
  listPlaylists,
  addTracks,
  playlistTracks,
  removeTrack,
  copyPlaylist,
  deletePlaylist,
  addFavorite,
  removeFavorite,
  listFavorites,
  isFavorite,
} = await import("../src/db/library.js");
const { isRequestChannel, requestChannelIdOf, missingPermissions } = await import("../src/discord/requestChannel.js");
const { closeDb } = await import("../src/db/database.js");

test.after(() => closeDb());

const makeMember = (opts: {
  id: string;
  guildId: string;
  perms?: bigint[];
  bot?: boolean;
  voiceChannelId?: string | null;
}) =>
  ({
    id: opts.id,
    displayName: `User-${opts.id}`,
    user: { bot: opts.bot ?? false },
    guild: { id: opts.guildId },
    permissions: {
      has: (flag: bigint) => (opts.perms ?? []).includes(flag),
    },
    voice: {
      channelId: opts.voiceChannelId ?? null,
      channel: opts.voiceChannelId ? { id: opts.voiceChannelId, name: "Voz QA" } : null,
    },
    displayAvatarURL: () => "https://example.com/avatar.png",
  }) as unknown as GuildMember;

const makeVoiceChannel = (members: GuildMember[]) =>
  ({
    id: "vc-1",
    name: "Voz QA",
    members: {
      filter: (fn: (m: GuildMember) => boolean) => ({
        values: () => members.filter(fn).values(),
        size: members.filter(fn).length,
      }),
    },
  }) as unknown as VoiceBasedChannel;

test("QA comandos: registro JSON cumple límites de Discord y contiene suite esperada", () => {
  const names = slashCommands.map((c) => c.name);
  assert.equal(new Set(names).size, names.length, `Duplicate command names: ${names.join(", ")}`);

  for (const required of [
    "play",
    "add",
    "buscar",
    "skip",
    "next",
    "stop",
    "pausa",
    "seguir",
    "cola",
    "sonando",
    "mezclar",
    "repetir",
    "volumen",
    "quitar",
    "limpiar",
    "unirme",
    "salir",
    "ayuda",
    "config",
    "radio",
    "playlist",
    "favoritos",
    "like",
    "Añadir a Bemol",
  ]) {
    assert.ok(names.includes(required), `Missing command: ${required}`);
  }

  for (const cmd of slashCommands) {
    assert.ok(cmd.name.length >= 1 && cmd.name.length <= 32, `Invalid command name length: ${cmd.name}`);
    if (cmd.type === ApplicationCommandType.Message) continue;
    assert.match(cmd.name, /^[a-z0-9_-]{1,32}$/, `Invalid slash name: ${cmd.name}`);
    assert.ok((cmd.description?.length ?? 0) >= 1 && (cmd.description?.length ?? 0) <= 100);
    const options = cmd.options ?? [];
    assert.ok(options.length <= 25, `${cmd.name} exceeds 25 options`);
  }

  const configJson = slashCommands.find((c) => c.name === "config")!;
  assert.equal(configJson.default_member_permissions, String(PermissionFlagsBits.ManageGuild));
  assert.deepEqual(configJson.contexts, [InteractionContextType.Guild]);
});

test("QA permisos: matriz admin / DJ / oyentes / solo con el bot / voteskip", () => {
  const guildId = "guild-perms-1";
  const admin = makeMember({ id: "u-admin", guildId, perms: [PermissionFlagsBits.ManageGuild] });
  const superAdmin = makeMember({ id: "u-super", guildId, perms: [PermissionFlagsBits.Administrator] });
  const dj = makeMember({ id: "u-dj", guildId });
  const listenerA = makeMember({ id: "u-a", guildId });
  const listenerB = makeMember({ id: "u-b", guildId });
  const bot = makeMember({ id: "u-bot", guildId, bot: true });

  // Sin DJs configurados: cualquiera gestiona, solo admin configura.
  assert.equal(isAdmin(admin), true);
  assert.equal(isAdmin(superAdmin), true);
  assert.equal(isAdmin(listenerA), false);
  assert.equal(isDj(listenerA), true);
  assert.equal(can(listenerA, "manage", makeVoiceChannel([listenerA, listenerB, bot])), true);
  assert.equal(can(listenerA, "config"), false);
  assert.equal(can(admin, "config"), true);

  // Con DJ configurado: listenerA pierde manage con otros humanos, lo mantiene si solo hay bots.
  assert.equal(addDj(guildId, dj.id), true);
  assert.equal(addDj(guildId, dj.id), false);
  assert.deepEqual(getDjs(guildId), [dj.id]);

  assert.equal(listeners(makeVoiceChannel([listenerA, bot])).length, 1);
  assert.equal(can(listenerA, "control", makeVoiceChannel([listenerA, listenerB])), true);
  assert.equal(can(listenerA, "manage", makeVoiceChannel([listenerA, listenerB, bot])), false);
  assert.equal(can(listenerA, "manage", makeVoiceChannel([listenerA, bot])), true);
  assert.equal(can(dj, "manage", makeVoiceChannel([listenerA, listenerB, dj])), true);
  assert.equal(can(admin, "manage", makeVoiceChannel([listenerA, listenerB])), true);
  assert.equal(can(dj, "config"), false);

  // Mensaje de denegación refleja DJs y voteskip.
  updateGuildSettings(guildId, { voteskip: true });
  assert.match(denialMessage("manage", guildId), /<@u-dj>/);
  assert.match(denialMessage("manage", guildId), /votación/);
  updateGuildSettings(guildId, { voteskip: false });
  assert.doesNotMatch(denialMessage("manage", guildId), /votación/);
  assert.match(denialMessage("config", guildId), /gestionar el servidor/i);

  assert.equal(removeDj(guildId, dj.id), true);
  assert.equal(removeDj(guildId, dj.id), false);
  clearDjs(guildId);
  assert.deepEqual(getDjs(guildId), []);
});

test("QA intención y wake word: español, inglés, tildes y títulos ambiguos", () => {
  assert.equal(matchesWakeWord("Bemol pon algo"), true);
  assert.equal(matchesWakeWord("hola bemol, skip"), true);
  assert.equal(matchesWakeWord("bemoles"), false);
  assert.equal(stripWakeWord("Bemol: pon salsa"), "pon salsa");

  assert.deepEqual(parseIntent("ven"), { type: "join" });
  assert.deepEqual(parseIntent("salte"), { type: "leave" });
  assert.deepEqual(parseIntent("skip 3"), { type: "skip", count: 3 });
  assert.deepEqual(parseIntent("salta"), { type: "skip", count: 1 });
  assert.deepEqual(parseIntent("pausa"), { type: "pause" });
  assert.deepEqual(parseIntent("sigue"), { type: "resume" });
  assert.deepEqual(parseIntent("para la música"), { type: "stop" });
  assert.deepEqual(parseIntent("anterior"), { type: "previous" });
  assert.deepEqual(parseIntent("mezcla"), { type: "shuffle" });
  assert.deepEqual(parseIntent("limpia"), { type: "clear" });
  assert.deepEqual(parseIntent("repite canción"), { type: "loop", mode: "track" });
  assert.deepEqual(parseIntent("repite cola"), { type: "loop", mode: "queue" });
  assert.deepEqual(parseIntent("repite no"), { type: "loop", mode: "off" });
  assert.deepEqual(parseIntent("volumen 80"), { type: "volume", level: 80 });
  assert.deepEqual(parseIntent("volumen"), { type: "volume", level: undefined });
  assert.deepEqual(parseIntent("quita 2"), { type: "remove", position: 2 });
  assert.deepEqual(parseIntent("cola 3"), { type: "queue", page: 3 });
  assert.deepEqual(parseIntent("qué suena"), { type: "nowplaying" });
  assert.deepEqual(parseIntent("busca salsa"), { type: "search", query: "salsa" });
  assert.deepEqual(parseIntent("pon en la cola Daft Punk"), { type: "play", query: "Daft Punk" });
  assert.deepEqual(parseIntent("añade a la cola Soda Stereo"), { type: "play", query: "Soda Stereo" });
  assert.deepEqual(parseIntent("pon https://youtu.be/dQw4w9WgXcQ"), { type: "play", query: "https://youtu.be/dQw4w9WgXcQ" });

  // Desambiguación en canal de música: una palabra = orden, varias = canción.
  assert.deepEqual(classifyRequest("sigue"), { kind: "command", intent: { type: "resume" } });
  assert.deepEqual(classifyRequest("Sigue así"), { kind: "song", query: "Sigue así" });
  assert.deepEqual(classifyRequest("adiós"), { kind: "command", intent: { type: "leave" } });
  assert.deepEqual(classifyRequest("Adiós amor"), { kind: "song", query: "Adiós amor" });
  assert.deepEqual(classifyRequest("ven"), { kind: "command", intent: { type: "join" } });
  assert.deepEqual(classifyRequest("Ven conmigo"), { kind: "song", query: "Ven conmigo" });
  assert.deepEqual(classifyRequest("pon salsa"), { kind: "song", query: "salsa" });
});

test("QA interacciones Discord (mock): guardas de servidor, permisos y botones sin sesión", async () => {
  const replies: unknown[] = [];
  const baseReply = async (p: unknown) => {
    replies.push(p);
    return p;
  };

  // DM rechazado en /config y /playlist y /radio.
  for (const commandName of ["config", "playlist", "radio", "ayuda"]) {
    replies.length = 0;
    await handleInteraction({
      isAutocomplete: () => false,
      isChatInputCommand: () => true,
      isMessageContextMenuCommand: () => false,
      isButton: () => false,
      isStringSelectMenu: () => false,
      isModalSubmit: () => false,
      commandName,
      guild: null,
      member: null,
      reply: baseReply,
    } as never);
    assert.equal(replies.length, 1);
    assert.equal((replies[0] as { flags?: number }).flags, MessageFlags.Ephemeral);
  }

  // Usuario sin ManageGuild bloqueado en /config.
  const member = makeMember({ id: "u-plain", guildId: "guild-ix-1" });
  replies.length = 0;
  await handleInteraction({
    isAutocomplete: () => false,
    isChatInputCommand: () => true,
    isMessageContextMenuCommand: () => false,
    isButton: () => false,
    isStringSelectMenu: () => false,
    isModalSubmit: () => false,
    commandName: "config",
    guild: { id: "guild-ix-1" },
    member,
    channel: null,
    reply: baseReply,
  } as never);
  assert.match((replies[0] as { content: string }).content, /gestionar el servidor/i);
  assert.equal((replies[0] as { flags?: number }).flags, MessageFlags.Ephemeral);

  // /ayuda responde ephemeral.
  replies.length = 0;
  await handleInteraction({
    isAutocomplete: () => false,
    isChatInputCommand: () => true,
    isMessageContextMenuCommand: () => false,
    isButton: () => false,
    isStringSelectMenu: () => false,
    isModalSubmit: () => false,
    commandName: "ayuda",
    guild: { id: "guild-ix-1" },
    member,
    channel: null,
    reply: baseReply,
  } as never);
  assert.equal((replies[0] as { flags?: number }).flags, MessageFlags.Ephemeral);
  assert.ok(((replies[0] as { embeds: unknown[] }).embeds).length === 1);

  // Botón añadir fuera de voz y botón stop sin sesión.
  replies.length = 0;
  await handleInteraction({
    isAutocomplete: () => false,
    isChatInputCommand: () => false,
    isMessageContextMenuCommand: () => false,
    isButton: () => true,
    isStringSelectMenu: () => false,
    isModalSubmit: () => false,
    customId: "bemol:add",
    guild: { id: "guild-ix-1" },
    member,
    channel: null,
    reply: baseReply,
  } as never);
  assert.match((replies[0] as { content: string }).content, /canal de voz/i);

  replies.length = 0;
  await handleInteraction({
    isAutocomplete: () => false,
    isChatInputCommand: () => false,
    isMessageContextMenuCommand: () => false,
    isButton: () => true,
    isStringSelectMenu: () => false,
    isModalSubmit: () => false,
    customId: "bemol:stop",
    guild: { id: "guild-ix-1" },
    member,
    channel: null,
    reply: baseReply,
  } as never);
  assert.match((replies[0] as { content: string }).content, /no estoy reproduciendo/i);
});

test("QA DB (:memory:): guildSettings, sessions, requestChannel y library", () => {
  const guildId = "guild-db-1";
  const initial = getGuildSettings(guildId);
  assert.equal(initial.stay247, false);
  assert.equal(initial.voteskip, true);
  assert.equal(effectiveVolume(initial), 50);

  const updated = updateGuildSettings(guildId, {
    defaultVolume: 85,
    stay247: true,
    idleLeaveMin: 12,
    emptyLeaveMin: 0,
    musicChannelId: "chan-music-1",
    autoplay: true,
    radio247Name: "Groove Salad",
    radio247Url: "https://ice1.somafm.com/groovesalad-128-mp3",
    requestPanelMessageId: "panel-123",
  });
  assert.equal(effectiveVolume(updated), 85);
  assert.equal(effectiveIdleLeaveMs(updated), 12 * 60_000);
  assert.equal(effectiveEmptyLeaveMs(updated), 0);
  assert.equal(requestChannelIdOf(guildId), "chan-music-1");
  assert.equal(isRequestChannel(guildId, "chan-music-1"), true);
  assert.equal(isRequestChannel(guildId, "other"), false);
  assert.ok(listMusicChannelGuilds().includes(guildId));

  const missing = missingPermissions({
    guild: { members: { me: { id: "bot" } } },
    permissionsFor: () => ({ has: (flag: bigint) => flag === PermissionFlagsBits.ViewChannel }),
  } as never);
  assert.ok(missing.includes("Gestionar mensajes"));
  assert.ok(missing.includes("Enviar mensajes"));
  assert.ok(!missing.includes("Ver canal"));

  // Sessions round-trip.
  const song = {
    id: "abc12345678",
    title: "Sesión",
    url: "https://youtu.be/abc12345678",
    durationMs: 180_000,
    thumbnail: null,
    author: "Artista",
    requestedBy: { id: "u1", name: "Uno" },
  };
  saveSession({
    guildId,
    voiceChannelId: "vc-1",
    textChannelId: "tc-1",
    current: song,
    queue: [song],
    positionMs: 42_000,
    volume: 70,
    loop: "queue",
    paused: true,
    savedAt: 1_700_000_000_000,
  });
  const loaded = loadSessions().find((s) => s.guildId === guildId);
  assert.ok(loaded);
  assert.equal(loaded.loop, "queue");
  assert.equal(loaded.paused, true);
  assert.equal(loaded.positionMs, 42_000);
  assert.equal(loaded.queue.length, 1);
  deleteSession(guildId);
  assert.equal(loadSessions().find((s) => s.guildId === guildId), undefined);

  // Library CRUD & limits.
  const libSong1 = { id: "s1", title: "Uno", url: "https://youtu.be/s1", durationMs: 100_000, thumbnail: null, author: "A" };
  const libSong2 = { id: "s2", title: "Dos", url: "https://youtu.be/s2", durationMs: 200_000, thumbnail: null, author: "B" };
  const pl = createPlaylist("u-lib-1", "Ana", "Favoritas QA");
  assert.throws(() => createPlaylist("u-lib-1", "Ana", "favoritas qa"));
  assert.equal(findPlaylist("u-lib-1", "FAVORITAS QA")?.id, pl.id);
  assert.deepEqual(addTracks(pl.id, [libSong1, libSong2, libSong1]), { added: 2, skipped: 1 });
  assert.equal(playlistTracks(pl.id).length, 2);
  assert.equal(removeTrack(pl.id, 1)?.id, "s1");
  assert.deepEqual(playlistTracks(pl.id).map((t) => t.id), ["s2"]);

  const copied = copyPlaylist(pl.id, "u-lib-2", "Beto");
  assert.equal(copied.ownerId, "u-lib-2");
  assert.equal(playlistTracks(copied.id).length, 1);
  assert.throws(() => copyPlaylist(pl.id, "u-lib-1", "Ana"));
  assert.equal(listPlaylists("u-lib-2").length, 1);

  deletePlaylist(pl.id);
  deletePlaylist(copied.id);
  assert.equal(listPlaylists("u-lib-1").length, 0);

  assert.equal(addFavorite("u-lib-1", libSong1), true);
  assert.equal(addFavorite("u-lib-1", libSong1), false);
  assert.equal(isFavorite("u-lib-1", "s1"), true);
  assert.equal(listFavorites("u-lib-1").length, 1);
  assert.equal(removeFavorite("u-lib-1", "s1"), true);
  assert.equal(isFavorite("u-lib-1", "s1"), false);
});
