import {
  EmbedBuilder,
  PermissionFlagsBits,
  type Client,
  type Guild,
  type GuildTextBasedChannel,
  type Message,
  type MessageCreateOptions,
} from "discord.js";
import type { Song } from "../audio/musicPlayer.js";
import { config } from "../config.js";
import { getGuildSettings, listMusicChannelGuilds, updateGuildSettings } from "../db/guildSettings.js";
import { BEMOL_COLOR, OK_COLOR, panelNotice } from "./embeds.js";
import { editPlayerPanel } from "./cover.js";
import type { GuildPlayer } from "../audio/player.js";
import { formatDuration } from "../util/time.js";

/**
 * Canal de música: cualquier mensaje escrito ahí es un pedido de canción.
 * Bemol borra el mensaje, pone la canción y mantiene un único panel fijo que
 * refleja siempre lo que suena. Lo nuevo desaparece solo; el historial que ya
 * había en el canal no se toca.
 *
 * El canal es el que se elige con `/config canal` o, si no, MUSIC_CHANNEL_ID.
 * Necesita el intent privilegiado Message Content para leer los mensajes.
 */

/** Permisos que Bemol necesita en el canal de música, con su nombre en Discord en español. */
const REQUIRED: [bigint, string][] = [
  [PermissionFlagsBits.ViewChannel, "Ver canal"],
  [PermissionFlagsBits.SendMessages, "Enviar mensajes"],
  [PermissionFlagsBits.EmbedLinks, "Insertar enlaces"],
  [PermissionFlagsBits.ReadMessageHistory, "Leer el historial de mensajes"],
  [PermissionFlagsBits.ManageMessages, "Gestionar mensajes"],
];

/** Tiempo que duran las confirmaciones cortas ("✅ añadida…"). */
export const CONFIRM_MS = 8_000;
/** Todo lo que no sea el panel y tenga más de esto se barre. */
const SWEEP_AFTER_MS = 90_000;
const SWEEP_EVERY_MS = 60_000;

const headers = new Map<string, Message>();
const inFlight = new Map<string, Promise<Message | null>>();
const warnedDelete = new Set<string>();

/** Canal de música del servidor: el de `/config canal` o, si no hay, el del .env. */
export function requestChannelIdOf(guildId: string): string | null {
  return getGuildSettings(guildId).musicChannelId ?? (config.musicChannelId || null);
}

export function isRequestChannel(guildId: string | null | undefined, channelId: string | null | undefined): boolean {
  if (!guildId || !channelId) return false;
  return requestChannelIdOf(guildId) === channelId;
}

export function missingPermissions(channel: GuildTextBasedChannel): string[] {
  const me = channel.guild.members.me;
  if (!me) return [];
  const perms = channel.permissionsFor(me);
  return REQUIRED.filter(([flag]) => !perms?.has(flag)).map(([, name]) => name);
}

/* ───────────────────────────── Quitar ───────────────────────────── */

/** Retira el panel fijo del canal de música actual (al cambiar de canal o desactivarlo). */
export async function removeRequestHeader(guild: Guild): Promise<void> {
  const header = headers.get(guild.id) ?? (await fetchStoredHeader(guild));
  headers.delete(guild.id);
  updateGuildSettings(guild.id, { requestPanelMessageId: null });
  if (header) await header.delete().catch(() => undefined);
}

/* ───────────────────────────── Panel fijo ───────────────────────────── */

async function requestTextChannel(guild: Guild): Promise<GuildTextBasedChannel | null> {
  const id = requestChannelIdOf(guild.id);
  if (!id) return null;
  const channel = await guild.channels.fetch(id).catch(() => null);
  // El MUSIC_CHANNEL_ID del .env es de un servidor concreto: en los demás no existe.
  return channel?.isTextBased() && !channel.isDMBased() && channel.guildId === guild.id ? channel : null;
}

async function fetchStoredHeader(guild: Guild): Promise<Message | null> {
  const settings = getGuildSettings(guild.id);
  if (!settings.requestPanelMessageId) return null;
  const channel = await requestTextChannel(guild);
  return channel ? await channel.messages.fetch(settings.requestPanelMessageId).catch(() => null) : null;
}

/** Devuelve el panel fijo del canal de música, creándolo si no existe. */
export async function ensureRequestHeader(guild: Guild): Promise<Message | null> {
  const pending = inFlight.get(guild.id);
  if (pending) return pending;

  const work = (async () => {
    const channel = await requestTextChannel(guild);
    if (!channel) return null;

    const cached = headers.get(guild.id);
    if (cached && cached.channelId === channel.id) return cached;

    let header = await fetchStoredHeader(guild);
    if (!header || header.channelId !== channel.id) {
      header = await channel.send(panelNotice(requestIdleEmbed(), true)).catch(() => null);
      if (!header) return null;
      updateGuildSettings(guild.id, { requestPanelMessageId: header.id });
    }
    headers.set(guild.id, header);
    return header;
  })();

  inFlight.set(guild.id, work);
  try {
    return await work;
  } finally {
    inFlight.delete(guild.id);
  }
}

/** Refleja el estado del reproductor en el panel fijo. */
export async function updateRequestHeader(guild: Guild, player?: GuildPlayer): Promise<void> {
  const header = await ensureRequestHeader(guild);
  if (!header) return;
  try {
    const updated = player ? await editPlayerPanel(header, player) : await header.edit(panelNotice(requestIdleEmbed(), true));
    if (headers.get(guild.id) === header) headers.set(guild.id, updated);
  } catch {
    // Lo borraron a mano: la próxima vez se vuelve a crear.
    headers.delete(guild.id);
    updateGuildSettings(guild.id, { requestPanelMessageId: null });
  }
}

/** Sin reproductor: el panel vuelve a las instrucciones. */
export async function setRequestHeaderIdle(guild: Guild): Promise<void> {
  await updateRequestHeader(guild);
}

/** Servidores con canal de música: los de `/config canal` y el del .env. */
async function musicChannelGuilds(client: Client<true>): Promise<string[]> {
  const ids = new Set(listMusicChannelGuilds());
  if (config.musicChannelId) {
    const channel = await client.channels.fetch(config.musicChannelId).catch(() => null);
    if (channel && "guildId" in channel && channel.guildId) ids.add(channel.guildId);
  }
  return [...ids];
}

export async function ensureAllRequestHeaders(client: Client<true>): Promise<void> {
  for (const guildId of await musicChannelGuilds(client)) {
    const guild = await client.guilds.fetch(guildId).catch(() => null);
    if (!guild) continue;
    const header = await ensureRequestHeader(guild);
    const channel = await requestTextChannel(guild);
    if (!channel) continue;
    const missing = missingPermissions(channel);
    console.log(
      `[canal de música] #${channel.name} en ${guild.name}: panel ${header ? "listo" : "sin publicar"}` +
        (missing.length ? ` · faltan permisos: ${missing.join(", ")}` : " · permisos OK"),
    );
  }
}

/* ───────────────────────────── Limpieza ───────────────────────────── */

/** Borra el mensaje del pedido. Sin permiso lo avisa una sola vez en el log. */
export function deleteRequest(message: Message): void {
  void message.delete().catch(() => {
    if (warnedDelete.has(message.guildId ?? "")) return;
    warnedDelete.add(message.guildId ?? "");
    console.warn("[canal de música] no puedo borrar mensajes: al bot le falta «Gestionar mensajes» en el canal");
  });
}

/** Publica un mensaje que se borra solo pasado un rato. */
export async function flash(
  channel: GuildTextBasedChannel,
  payload: MessageCreateOptions,
  ms = CONFIRM_MS,
): Promise<Message | null> {
  const sent = await channel.send({ allowedMentions: { parse: [] }, ...payload }).catch(() => null);
  if (sent) autoDelete(sent, ms);
  return sent;
}

export function autoDelete(message: Message, ms: number): void {
  setTimeout(() => void message.delete().catch(() => undefined), ms).unref();
}

/**
 * Red de seguridad: cada minuto barre del canal de música lo publicado después
 * del panel fijo que no sea el propio panel (mensajes que no se pudieron
 * borrar, respuestas de otros comandos…). Lo anterior al panel, el historial
 * que ya tenía el canal, nunca se toca.
 */
export function startRequestSweeper(client: Client<true>): void {
  const timer = setInterval(() => {
    void sweepAll(client).catch((error) => console.warn("[canal de música] fallo al barrer:", error instanceof Error ? error.message : error));
  }, SWEEP_EVERY_MS);
  timer.unref();
}

async function sweepAll(client: Client<true>): Promise<void> {
  for (const guildId of await musicChannelGuilds(client)) {
    const guild = client.guilds.cache.get(guildId);
    if (!guild) continue;
    const channel = await requestTextChannel(guild);
    if (!channel || !("bulkDelete" in channel)) continue;
    if (!channel.permissionsFor(guild.members.me!)?.has(PermissionFlagsBits.ManageMessages)) continue;

    const headerId = getGuildSettings(guildId).requestPanelMessageId;
    if (!headerId) continue;
    // Solo lo posterior al panel: los ids de Discord crecen con el tiempo.
    const recent = await channel.messages.fetch({ limit: 50, after: headerId }).catch(() => null);
    if (!recent) continue;
    const now = Date.now();
    const stale = recent.filter((message) => message.id !== headerId && !message.pinned && now - message.createdTimestamp > SWEEP_AFTER_MS);
    if (stale.size) await channel.bulkDelete(stale, true).catch(() => undefined);
  }
}

/* ───────────────────────────── Embeds ───────────────────────────── */

export function requestIdleEmbed(): EmbedBuilder {
  const w = config.wakeWord;
  return new EmbedBuilder()
    .setColor(BEMOL_COLOR)
    .setAuthor({ name: "🎵  Canal de música" })
    .setDescription(
      [
        "Escribe el **nombre de una canción** o pega un **enlace** (YouTube, Spotify, Deezer, SoundCloud) y la pongo.",
        "Tu mensaje se borra solo para que el canal quede limpio, y aquí verás lo que suena.",
        "",
        "**También entiendo:** `skip` · `pausa` · `sigue` · `para` · `cola` · `mezcla` · `volumen 50` · `quita 3`",
        "",
        `Tienes que estar en un canal de voz. Fuera de este canal, usa \`/play\` o \`${w} pon ...\`.`,
      ].join("\n"),
    )
    .setFooter({ text: "Nada sonando ahora mismo" });
}

/** Confirmación corta tras un pedido; se borra sola en unos segundos. */
export function requestConfirmEmbed(options: {
  songs: Song[];
  started: boolean;
  label?: string;
  pendingCount: number;
  position: number;
}): EmbedBuilder {
  const { songs, started, label, pendingCount, position } = options;
  const first = songs[0];
  const requester = first?.requestedBy;
  const total = songs.length + pendingCount;

  let text: string;
  if (total > 1) {
    const importing = pendingCount > 0 ? ` · ⏳ importando ${pendingCount} más` : "";
    text = `✅ **${clean(label ?? first?.title ?? "Playlist")}** · ${total} canciones a la cola${importing}`;
  } else if (started) {
    text = `▶ Pongo **${clean(first?.title ?? "")}**${first?.durationMs ? ` \`${formatDuration(first.durationMs)}\`` : ""}`;
  } else {
    text = `✅ **${clean(first?.title ?? "")}** · posición #${position}`;
  }

  const embed = new EmbedBuilder().setColor(started ? BEMOL_COLOR : OK_COLOR).setDescription(text);
  if (requester?.name) embed.setFooter({ text: `Pedida por ${requester.name}`, iconURL: requester.avatarUrl });
  return embed;
}

function clean(value: string): string {
  return value.replace(/\[/g, "(").replace(/\]/g, ")").replace(/([*_`~\\])/g, "\\$1").slice(0, 120);
}
