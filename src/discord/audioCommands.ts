import {
  MessageFlags,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
  type GuildMember,
  type GuildTextBasedChannel,
} from "discord.js";
import type { AudioIntent } from "../audio/audioIntent.js";
import { historyFor } from "../audio/history.js";
import type { GuildPlayer } from "../audio/player.js";
import { getVoiceSession } from "../audio/registry.js";
import { historyEmbed } from "./audioReplies.js";
import { infoEmbed, okEmbed } from "./embeds.js";
import { can, denialMessage, type Action } from "./permissions.js";
import { deliver, isGuildMember, playFor, textChannelFrom, type MusicReply } from "./playback.js";
import { CONFIRM_MS, isRequestChannel } from "./requestChannel.js";

/**
 * Bemol 2.5: historial, temporizador para dormir, mover en la cola y
 * reproducir siguiente.
 */

export const audioCommands = [
  new SlashCommandBuilder()
    .setName("historial")
    .setDescription("Lo que ha sonado en este servidor")
    .addIntegerOption((option) => option.setName("pagina").setDescription("Página").setMinValue(1)),
  new SlashCommandBuilder()
    .setName("dormir")
    .setDescription("Temporizador: paro la música y me salgo pasado un tiempo")
    .addIntegerOption((option) => option.setName("minutos").setDescription("Dentro de cuántos minutos").setMinValue(1).setMaxValue(720))
    .addStringOption((option) =>
      option
        .setName("accion")
        .setDescription("En vez de minutos")
        .addChoices(
          { name: "Al acabar la canción actual", value: "endOfTrack" },
          { name: "Cancelar el temporizador", value: "cancel" },
          { name: "Ver cuánto falta", value: "status" },
        ),
    ),
  new SlashCommandBuilder()
    .setName("mover")
    .setDescription("Mueve una canción de la cola a otra posición")
    .addIntegerOption((option) => option.setName("desde").setDescription("Posición actual en /cola").setRequired(true).setMinValue(1))
    .addIntegerOption((option) => option.setName("hasta").setDescription("Nueva posición (1 = la siguiente)").setRequired(true).setMinValue(1)),
  new SlashCommandBuilder()
    .setName("playnext")
    .setDescription("Pone una canción justo después de la actual")
    .addStringOption((option) =>
      option.setName("cancion").setDescription("Nombre, artista o enlace").setRequired(true),
    ),
];

export const AUDIO_COMMAND_NAMES = new Set(audioCommands.map((command) => command.name));

/** Permiso que pide cada orden nueva (null = solo lectura). */
export function audioActionFor(intent: AudioIntent): Action | null {
  switch (intent.type) {
    case "history":
      return null;
    case "sleep":
      return intent.action === "status" ? null : "manage";
    case "move":
    case "playnext":
      return "manage";
  }
}

/** Convierte un slash command de 2.5 en la misma intención que su orden de texto. */
function intentFromSlash(interaction: ChatInputCommandInteraction): AudioIntent | string {
  const options = interaction.options;
  switch (interaction.commandName) {
    case "historial":
      return { type: "history", page: options.getInteger("pagina") ?? 1 };
    case "dormir": {
      const minutes = options.getInteger("minutos");
      const action = options.getString("accion") as "endOfTrack" | "cancel" | "status" | null;
      if (action) return { type: "sleep", action };
      if (minutes) return { type: "sleep", action: "set", ms: minutes * 60_000 };
      return { type: "sleep", action: "status" };
    }
    case "mover":
      return { type: "move", from: options.getInteger("desde", true), to: options.getInteger("hasta", true) };
    case "playnext":
      return { type: "playnext", query: options.getString("cancion", true) };
    default:
      return "Comando desconocido.";
  }
}

/** Mensajes que indican que no pasó nada (van en privado). */
function isNoop(message: string): boolean {
  return /^(No |Ya |Esa |Ese )/.test(message);
}

function inBotChannel(member: GuildMember, session: GuildPlayer): boolean {
  return Boolean(member.voice.channelId && member.voice.channelId === session.channelId);
}

async function applyToPlayer(
  member: GuildMember,
  intent: Exclude<AudioIntent, { type: "history" | "playnext" }>,
  textChannel: GuildTextBasedChannel | null,
): Promise<string> {
  const session = getVoiceSession(member.guild.id);
  if (!session) return "No estoy reproduciendo nada. Pon algo con `/play`.";
  const required = audioActionFor(intent);
  if (required && !inBotChannel(member, session)) {
    return `Estoy en **${session.channelName ?? "otro canal"}**. Métete ahí para controlar la música.`;
  }
  if (required && !can(member, required, session.voiceChannel)) return denialMessage(required, member.guild.id);
  if (required) session.setTextChannel(textChannel);
  return runOnPlayer(session, intent);
}

/** La parte que toca el reproductor, sin permisos (reutilizable desde otros sitios). */
export async function runOnPlayer(
  session: GuildPlayer,
  intent: Extract<AudioIntent, { type: "sleep" | "move" }>,
): Promise<string> {
  switch (intent.type) {
    case "move":
      return session.move(intent.from, intent.to);
    case "sleep":
      if (intent.action === "set") return session.setSleepTimer(intent.ms);
      if (intent.action === "endOfTrack") return session.sleepAtEndOfTrack();
      if (intent.action === "cancel") return session.cancelSleep();
      return session.sleepStatus();
  }
}

/**
 * Ejecuta una orden de 2.5 venida del chat ("Bemol dormir 20"). Devuelve un
 * texto (aviso) o una respuesta con embeds, como `dispatchIntent` en handlers.ts.
 */
export async function runAudioIntent(
  member: GuildMember,
  intent: AudioIntent,
  textChannel: GuildTextBasedChannel | null,
): Promise<string | MusicReply> {
  if (intent.type === "history") return { embeds: [historyEmbed(historyFor(member.guild.id), intent.page)] };
  if (intent.type === "playnext") {
    const session = getVoiceSession(member.guild.id);
    if (session && !can(member, "manage", session.voiceChannel)) return denialMessage("manage", member.guild.id);
    return playFor(member, intent.query, textChannel, { next: true });
  }
  const message = await applyToPlayer(member, intent, textChannel);
  return { embeds: [isNoop(message) ? infoEmbed(message) : okEmbed(message)] };
}

export async function handleAudioSlash(interaction: ChatInputCommandInteraction): Promise<void> {
  if (!interaction.guild || !isGuildMember(interaction.member)) {
    await interaction.reply({ content: "Usa este comando en un servidor.", flags: MessageFlags.Ephemeral });
    return;
  }
  const member = interaction.member;
  const textChannel = textChannelFrom(interaction);
  const intent = intentFromSlash(interaction);
  if (typeof intent === "string") {
    await interaction.reply({ content: intent, flags: MessageFlags.Ephemeral });
    return;
  }

  if (intent.type === "history") {
    await interaction.reply({ embeds: [historyEmbed(historyFor(interaction.guild.id), intent.page)], flags: MessageFlags.Ephemeral });
    return;
  }

  if (intent.type === "playnext") {
    const session = getVoiceSession(interaction.guild.id);
    if (session && !can(member, "manage", session.voiceChannel)) {
      await interaction.reply({ content: denialMessage("manage", interaction.guild.id), flags: MessageFlags.Ephemeral });
      return;
    }
    await interaction.deferReply();
    const reply = await playFor(member, intent.query, textChannel, { next: true });
    await deliver(reply, (payload) => interaction.editReply(payload));
    return;
  }

  const message = await applyToPlayer(member, intent, textChannel);
  if (isNoop(message) || /^(Eso lo pueden|Estoy en)/.test(message)) {
    await interaction.reply({ content: message, flags: MessageFlags.Ephemeral });
    return;
  }
  await interaction.reply({ embeds: [okEmbed(message)] });
  if (isRequestChannel(interaction.guild.id, interaction.channelId)) {
    setTimeout(() => void interaction.deleteReply().catch(() => undefined), CONFIRM_MS).unref();
  }
}
