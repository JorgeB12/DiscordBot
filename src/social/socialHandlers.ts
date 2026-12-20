import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  type AutocompleteInteraction,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Client,
  type GuildMember,
  type Message,
} from "discord.js";
import { getVoiceSession } from "../audio/registry.js";
import { searchTracks, type Song } from "../audio/musicPlayer.js";
import { listPlaylists, toLibrarySong, type LibrarySong } from "../db/library.js";
import {
  deleteAllSocialData,
  deleteQuizScores,
  exportSocialData,
  getPartySettings,
  quizLeaderboard,
  savePartySettings,
  type PartySettings,
} from "../db/socialStore.js";
import { BEMOL_COLOR, ERROR_COLOR, MUTED_COLOR, OK_COLOR } from "../discord/embeds.js";
import { can, denialMessage, isDj, listeners } from "../discord/permissions.js";
import { isGuildMember, joinChannel, textChannelFrom } from "../discord/playback.js";
import { BLEND, acceptBlend, cancelBlend, declineBlend, inviteBlend, pendingBlends } from "./socialBlend.js";
import { SOCIAL_COMMAND_NAMES, SOCIAL_IDS, SOCIAL_PREFIX } from "./socialCommands.js";
import { setSocialSink, socialEvents, startSocialMaintenance, type PartyEndSummary } from "./socialHooks.js";
import {
  PARTY_REACTIONS,
  REACTION_EMOJI,
  clampPartySettings,
  endParty,
  getParty,
  startParty,
  type PartyReaction,
  type PartySession,
} from "./socialParty.js";
import { compatibility, deleteProfile, updateProfile, viewProfile } from "./socialProfile.js";
import { abortQuiz, handleQuizButton, quizBusy, startQuiz, stopQuiz } from "./socialQuizRunner.js";
import { count, escapeMarkdown } from "./socialText.js";
import {
  WRAPPED,
  deleteWrapped,
  disableWrapped,
  enableWrapped,
  exportWrapped,
  isWrappedOn,
  weekdayName,
  wrappedFor,
  type WrappedPeriod,
} from "./socialWrapped.js";
import { formatDurationWords } from "../util/time.js";

/**
 * Bemol 3.0 en Discord: atiende /blend, /wrapped, /perfil, /fiesta, /quiz y
 * /misdatos, sus botones `soc:` y los avisos de los ganchos del reproductor.
 *
 * Privacidad: Wrapped solo registra a quien lo activa; un Blend solo usa las
 * favoritas de quien invita y de quien acepta; los perfiles privados solo los
 * ve su dueño; todo lo personal se responde en efímero salvo que se pida
 * publicarlo; los borrados piden confirmación.
 */

export { SOCIAL_COMMAND_NAMES, SOCIAL_PREFIX };

const EPHEMERAL = MessageFlags.Ephemeral;
const NO_MENTIONS = { parse: [] as [] };

const note = (text: string, color = BEMOL_COLOR) => new EmbedBuilder().setColor(color).setDescription(text);
const errorText = (error: unknown, fallback: string) => (error instanceof Error ? error.message : fallback);

async function replyEphemeral(interaction: ChatInputCommandInteraction | ButtonInteraction, text: string, color = BEMOL_COLOR) {
  const payload = { embeds: [note(text, color)], flags: EPHEMERAL, allowedMentions: NO_MENTIONS } as const;
  if (interaction.deferred || interaction.replied) await interaction.followUp(payload);
  else await interaction.reply(payload);
}

/** Está en el mismo canal de voz que Bemol. */
export function inBotChannel(member: Pick<GuildMember, "voice" | "guild">): boolean {
  const session = getVoiceSession(member.guild.id);
  return Boolean(session?.channelId && member.voice.channelId === session.channelId);
}

function listenerCount(guildId: string): number {
  return listeners(getVoiceSession(guildId)?.voiceChannel).length;
}

function confirmRow(yesId: string, noId: string, label: string) {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(yesId).setLabel(label).setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId(noId).setLabel("Cancelar").setStyle(ButtonStyle.Secondary),
  );
}

/* ───────────────────────────── Entrada ───────────────────────────── */

export async function handleSocialSlash(interaction: ChatInputCommandInteraction): Promise<void> {
  if (!interaction.guild || !isGuildMember(interaction.member)) {
    await interaction.reply({ content: "Usa este comando en un servidor.", flags: EPHEMERAL });
    return;
  }
  const member = interaction.member;
  try {
    switch (interaction.commandName) {
      case "blend":
        return await handleBlend(interaction, member);
      case "wrapped":
        return await handleWrapped(interaction, member);
      case "perfil":
        return await handleProfile(interaction, member);
      case "fiesta":
        return await handleParty(interaction, member);
      case "quiz":
        return await handleQuiz(interaction, member);
      case "misdatos":
        return await handleMyData(interaction, member);
    }
  } catch (error) {
    await replyEphemeral(interaction, errorText(error, "No pude hacerlo."), ERROR_COLOR).catch(() => undefined);
  }
}

/** Botones `soc:`. Devuelve si el botón era suyo. */
export async function handleSocialComponent(interaction: ButtonInteraction): Promise<boolean> {
  const id = interaction.customId;
  if (!id.startsWith(SOCIAL_PREFIX)) return false;
  if (!interaction.guild || !isGuildMember(interaction.member)) return true;
  const member = interaction.member;
  try {
    if (id.startsWith("soc:quiz:")) {
      if (id.startsWith(SOCIAL_IDS.quizAnswer) && !inBotChannel(member)) {
        await replyEphemeral(interaction, "Para jugar, métete al canal de voz donde suena el quiz.");
        return true;
      }
      if (await handleQuizButton(interaction, member)) return true;
    } else if (id.startsWith(SOCIAL_IDS.partyReact) || id === SOCIAL_IDS.partyRefresh) {
      await handlePartyButton(interaction, member);
      return true;
    } else if (id.startsWith(SOCIAL_IDS.blendAccept) || id.startsWith(SOCIAL_IDS.blendDecline) || id.startsWith(SOCIAL_IDS.blendCancel)) {
      await handleBlendButton(interaction, member);
      return true;
    } else if (id === SOCIAL_IDS.wrappedDeleteConfirm || id === SOCIAL_IDS.dataDeleteConfirm) {
      // Solo quien pidió el borrado ve este botón (mensaje efímero) y solo borra lo suyo.
      const text =
        id === SOCIAL_IDS.wrappedDeleteConfirm
          ? `🗑️ Borradas ${deleteWrapped(member.id)} escuchas y Wrapped desactivado.`
          : deletionText(deleteAllSocialData(member.id));
      await interaction.update({ embeds: [note(text, OK_COLOR)], components: [] });
      return true;
    } else if (id === SOCIAL_IDS.wrappedDeleteCancel || id === SOCIAL_IDS.dataDeleteCancel) {
      await interaction.update({ embeds: [note("No borré nada.", MUTED_COLOR)], components: [] });
      return true;
    }
  } catch (error) {
    await replyEphemeral(interaction, errorText(error, "No pude hacerlo."), ERROR_COLOR).catch(() => undefined);
    return true;
  }
  await replyEphemeral(interaction, "Este botón ya no está activo.");
  return true;
}

/** Autocompletado de /quiz iniciar playlist: solo las playlists de quien escribe. */
export async function handleSocialAutocomplete(interaction: AutocompleteInteraction): Promise<void> {
  const typed = String(interaction.options.getFocused() ?? "").toLowerCase();
  const choices = listPlaylists(interaction.user.id)
    .filter((playlist) => playlist.name.toLowerCase().includes(typed))
    .slice(0, 25)
    .map((playlist) => ({ name: playlist.name.slice(0, 100), value: playlist.name.slice(0, 100) }));
  await interaction.respond(choices).catch(() => undefined);
}

/* ───────────────────────────── Blend ───────────────────────────── */

function blendButtons(inviteId: number) {
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`${SOCIAL_IDS.blendAccept}${inviteId}`).setLabel("Aceptar Blend").setEmoji("🤝").setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`${SOCIAL_IDS.blendDecline}${inviteId}`).setLabel("Rechazar").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`${SOCIAL_IDS.blendCancel}${inviteId}`).setLabel("Retirar").setStyle(ButtonStyle.Secondary),
    ),
  ];
}

async function handleBlend(interaction: ChatInputCommandInteraction, member: GuildMember): Promise<void> {
  const sub = interaction.options.getSubcommand();
  if (sub === "invitar") {
    const target = interaction.options.getUser("usuario", true);
    const { invite, existing } = inviteBlend({
      guildId: member.guild.id,
      fromId: member.id,
      fromName: member.displayName,
      toId: target.id,
      toIsBot: target.bot,
    });
    if (existing) {
      await replyEphemeral(interaction, `Ya tienes una invitación pendiente con <@${target.id}>. Caduca <t:${Math.floor(invite.expiresAt / 1000)}:R>.`);
      return;
    }
    const hours = Math.round(BLEND.inviteTtlMs / 3_600_000);
    await interaction.reply({
      content: `<@${target.id}>`,
      embeds: [
        note(
          `🤝 **${escapeMarkdown(member.displayName, 40)}** te invita a hacer un **Blend**: una playlist que mezcla las favoritas de los dos.\n` +
            `Tus favoritas solo se usan si aceptas. Caduca en ${hours} h.`,
        ),
      ],
      components: blendButtons(invite.id),
      // Solo avisamos a la persona invitada.
      allowedMentions: { users: [target.id] },
    });
    return;
  }
  // pendientes
  const pending = pendingBlends(member.id);
  if (!pending.length) {
    await replyEphemeral(interaction, "No tienes invitaciones de Blend pendientes.");
    return;
  }
  const first = pending.slice(0, 5);
  await interaction.reply({
    embeds: [
      note(
        first.map((invite) => `• De <@${invite.fromId}> · caduca <t:${Math.floor(invite.expiresAt / 1000)}:R>`).join("\n") +
          (pending.length > 5 ? `\n…y ${pending.length - 5} más.` : ""),
      ).setTitle("🤝 Invitaciones de Blend"),
    ],
    components: first.map((invite) =>
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`${SOCIAL_IDS.blendAccept}${invite.id}`)
          .setLabel(`Aceptar de ${invite.fromName}`.slice(0, 80))
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`${SOCIAL_IDS.blendDecline}${invite.id}`).setLabel("Rechazar").setStyle(ButtonStyle.Secondary),
      ),
    ),
    flags: EPHEMERAL,
    allowedMentions: NO_MENTIONS,
  });
}

async function handleBlendButton(interaction: ButtonInteraction, member: GuildMember): Promise<void> {
  const id = interaction.customId;
  const inviteId = Number(id.slice(id.lastIndexOf(":") + 1));
  // Los permisos los comprueba socialBlend: solo quien invitó puede retirar y solo la persona invitada responde.
  if (id.startsWith(SOCIAL_IDS.blendCancel)) {
    cancelBlend(inviteId, member.id);
    await interaction.update({ content: "", embeds: [note("🤝 Invitación de Blend retirada.", MUTED_COLOR)], components: [], allowedMentions: NO_MENTIONS });
    return;
  }
  if (id.startsWith(SOCIAL_IDS.blendDecline)) {
    declineBlend(inviteId, member.id);
    await interaction.update({ content: "", embeds: [note("🤝 Invitación de Blend rechazada.", MUTED_COLOR)], components: [], allowedMentions: NO_MENTIONS });
    return;
  }
  const invite = pendingBlends(member.id).find((item) => item.id === inviteId);
  const inviter = invite ? await interaction.guild?.members.fetch(invite.fromId).catch(() => null) : null;
  const outcome = acceptBlend(inviteId, member.id, { from: inviter?.displayName ?? invite?.fromName ?? "Blend", to: member.displayName });
  const saved = outcome.playlists.toUser ?? outcome.playlists.fromUser;
  const lines = [
    `🤝 **Blend listo**: ${outcome.tracks.length} canciones (${outcome.sharedCount} en común).`,
    saved ? `Guardado como **${escapeMarkdown(saved.name)}** en vuestras playlists (\`/playlist\`).` : "",
    ...outcome.errors.map((error) => `⚠️ ${error}`),
  ].filter(Boolean);
  await interaction.update({ content: "", embeds: [note(lines.join("\n"), OK_COLOR)], components: [], allowedMentions: NO_MENTIONS });
}

/* ───────────────────────────── Wrapped ───────────────────────────── */

export function wrappedEmbedFor(userId: string, name: string, period: WrappedPeriod, now = Date.now()): EmbedBuilder {
  const summary = wrappedFor(userId, period, now);
  const out = new EmbedBuilder().setColor(BEMOL_COLOR).setTitle(`🎁 Wrapped de ${escapeMarkdown(name, 40)} · ${summary.label}`);
  if (!summary.plays) return out.setDescription("Todavía no hay escuchas en este periodo. ¡Pon algo de música!");
  const songs = summary.topSongs.map((song, i) => `${i + 1}. [${escapeMarkdown(song.title, 60)}](${song.url}) · ${song.plays}×`).join("\n");
  const artists = summary.topArtists.map((artist, i) => `${i + 1}. ${escapeMarkdown(artist.name, 40)} · ${artist.plays}×`).join("\n");
  return out
    .setDescription(
      `**${summary.personality}**\n` +
        `${count(summary.plays, "escucha", "escuchas")} · ${formatDurationWords(summary.listenedMs)} · ${count(summary.distinctSongs, "canción", "canciones")} · ${count(summary.distinctArtists, "artista", "artistas")}`,
    )
    .addFields(
      { name: "Canciones", value: songs || "—", inline: true },
      { name: "Artistas", value: artists || "—", inline: true },
      {
        name: "Tus hábitos",
        value:
          `Hora favorita: ${summary.topHour === null ? "—" : `${summary.topHour}:00`} · ` +
          `día: ${summary.topWeekday === null ? "—" : weekdayName(summary.topWeekday)} · ` +
          `racha: ${count(summary.longestStreakDays, "día", "días")}`,
      },
    );
}

async function handleWrapped(interaction: ChatInputCommandInteraction, member: GuildMember): Promise<void> {
  const sub = interaction.options.getSubcommand();
  if (sub === "activar") {
    const { alreadyOn } = enableWrapped(member.id);
    await replyEphemeral(
      interaction,
      alreadyOn
        ? "Wrapped ya estaba activado."
        : `✅ Wrapped activado. Desde ahora apunto las canciones que escuches conmigo (más de ${WRAPPED.minListenMs / 1000} s). ` +
            `Se borran solas a los ${WRAPPED.retentionDays} días; \`/wrapped borrar\` lo borra todo cuando quieras.`,
      OK_COLOR,
    );
    return;
  }
  if (sub === "desactivar") {
    const deleteData = interaction.options.getBoolean("borrar") ?? false;
    const { wasOn, deleted } = disableWrapped(member.id, { deleteData });
    const text = !wasOn
      ? "Wrapped no estaba activado."
      : deleteData
        ? `Wrapped desactivado y ${deleted} escuchas borradas.`
        : "Wrapped desactivado. Lo ya guardado sigue ahí (bórralo con `/wrapped borrar`).";
    await replyEphemeral(interaction, text, OK_COLOR);
    return;
  }
  if (sub === "borrar") {
    await interaction.reply({
      embeds: [note("¿Borrar todo tu historial de Wrapped? No se puede deshacer.", ERROR_COLOR)],
      components: [confirmRow(SOCIAL_IDS.wrappedDeleteConfirm, SOCIAL_IDS.wrappedDeleteCancel, "Sí, borrar")],
      flags: EPHEMERAL,
    });
    return;
  }
  if (sub === "exportar") {
    const data = exportWrapped(member.id);
    const file = new AttachmentBuilder(Buffer.from(JSON.stringify(data, null, 2), "utf8"), { name: "bemol-wrapped.json" });
    await interaction.reply({ content: `Todo lo que guardo de tu Wrapped (${count(data.plays.length, "escucha", "escuchas")}).`, files: [file], flags: EPHEMERAL });
    return;
  }
  // ver: solo el propio Wrapped; público únicamente si su dueño lo pide.
  const period = (interaction.options.getString("periodo") ?? "año") as WrappedPeriod;
  const isPublic = interaction.options.getBoolean("publico") ?? false;
  if (!isWrappedOn(member.id) && !exportWrapped(member.id).plays.length) {
    await replyEphemeral(interaction, "No tienes Wrapped activado. Actívalo con `/wrapped activar` (es opcional y lo puedes borrar cuando quieras).");
    return;
  }
  await interaction.reply({
    embeds: [wrappedEmbedFor(member.id, member.displayName, period)],
    flags: isPublic ? undefined : EPHEMERAL,
    allowedMentions: NO_MENTIONS,
  });
}

/* ───────────────────────────── Perfiles ───────────────────────────── */

async function anthemFrom(text: string, member: GuildMember): Promise<LibrarySong | null> {
  const query = text.trim();
  if (!query) return null;
  if (/^(actual|esta|la que suena)$/i.test(query)) {
    const current = getVoiceSession(member.guild.id)?.current;
    if (!current || current.kind === "stream") throw new Error("Ahora no suena ninguna canción que poner como himno.");
    return toLibrarySong(current);
  }
  const [found] = await searchTracks(query, { id: member.id, name: member.displayName }, 1);
  if (!found) throw new Error(`No encontré «${escapeMarkdown(query, 60)}».`);
  return toLibrarySong(found);
}

async function handleProfile(interaction: ChatInputCommandInteraction, member: GuildMember): Promise<void> {
  const sub = interaction.options.getSubcommand();
  if (sub === "editar") {
    const anthemText = interaction.options.getString("himno");
    if (anthemText) await interaction.deferReply({ flags: EPHEMERAL });
    const profile = updateProfile(member.id, {
      bio: interaction.options.getString("bio") ?? undefined,
      genres: interaction.options.getString("generos") ?? undefined,
      anthem: anthemText ? await anthemFrom(anthemText, member) : undefined,
      isPublic: interaction.options.getBoolean("publico") ?? undefined,
      showStats: interaction.options.getBoolean("estadisticas") ?? undefined,
    });
    const statsNote = profile.showStats && !isWrappedOn(member.id) ? "\nℹ️ Para mostrar estadísticas activa también `/wrapped activar`." : "";
    const text = `✅ Perfil guardado (${profile.isPublic ? "público" : "privado"}).${statsNote}`;
    if (interaction.deferred) await interaction.editReply({ embeds: [note(text, OK_COLOR)] });
    else await replyEphemeral(interaction, text, OK_COLOR);
    return;
  }
  if (sub === "compatibilidad") {
    const target = interaction.options.getUser("usuario", true);
    const result = compatibility(member.id, target.id);
    const lines = [
      `💞 Compatibilidad con <@${target.id}>: **${result.score}%**`,
      result.sharedSongs.length ? `Canciones en común: ${result.sharedSongs.map((song) => escapeMarkdown(song.title, 40)).join(", ")}` : "",
      result.sharedArtists.length ? `Artistas en común: ${result.sharedArtists.map((name) => escapeMarkdown(name, 30)).join(", ")}` : "",
      result.sharedGenres.length ? `Géneros en común: ${result.sharedGenres.map((genre) => escapeMarkdown(genre, 24)).join(", ")}` : "",
    ].filter(Boolean);
    await replyEphemeral(interaction, lines.join("\n"));
    return;
  }
  if (sub === "borrar") {
    await replyEphemeral(interaction, deleteProfile(member.id) ? "🗑️ Perfil borrado." : "No tenías perfil.", OK_COLOR);
    return;
  }
  // ver
  const target = interaction.options.getUser("usuario") ?? interaction.user;
  await interaction.reply({
    embeds: [profileEmbed(member.id, target.id, target.displayName ?? target.username, member.guild.id)],
    flags: EPHEMERAL,
    allowedMentions: NO_MENTIONS,
  });
}

export function profileEmbed(viewerId: string, targetId: string, name: string, guildId?: string): EmbedBuilder {
  const view = viewProfile(viewerId, targetId, guildId);
  const out = new EmbedBuilder().setColor(BEMOL_COLOR).setTitle(`🎼 ${escapeMarkdown(name, 40)}`);
  if (!view.visible) return out.setColor(MUTED_COLOR).setDescription("Este perfil musical es privado.");
  const own = viewerId === targetId;
  if (!view.profile && !own) return out.setColor(MUTED_COLOR).setDescription("Todavía no tiene perfil musical.");
  const profile = view.profile;
  const lines = [
    profile?.bio ? `*${escapeMarkdown(profile.bio, 200)}*` : own ? "Sin bio. Edítalo con `/perfil editar`." : "",
    profile?.genres.length ? `**Géneros:** ${profile.genres.map((genre) => escapeMarkdown(genre, 24)).join(", ")}` : "",
    profile?.anthem ? `**Himno:** [${escapeMarkdown(profile.anthem.title, 80)}](${profile.anthem.url})` : "",
    `**Favoritas:** ${view.favoritesCount}`,
    view.topArtists.length ? `**Más escuchados:** ${view.topArtists.map((artist) => escapeMarkdown(artist, 30)).join(", ")}` : "",
    view.quizPoints !== null ? `**Quiz:** ${view.quizPoints} pts en este servidor` : "",
    own && profile ? `_Perfil ${profile.isPublic ? "público" : "privado"}._` : "",
  ].filter(Boolean);
  return out.setDescription(lines.join("\n"));
}

/* ───────────────────────────── Modo fiesta ───────────────────────────── */

const partyCards = new Map<string, Message>();

function partyReactionRow(counts?: Record<PartyReaction, number>) {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    ...PARTY_REACTIONS.map((reaction) =>
      new ButtonBuilder()
        .setCustomId(`${SOCIAL_IDS.partyReact}${reaction}`)
        .setEmoji(REACTION_EMOJI[reaction])
        .setLabel(String(counts?.[reaction] ?? 0))
        .setStyle(reaction === "down" ? ButtonStyle.Danger : ButtonStyle.Secondary),
    ),
    new ButtonBuilder().setCustomId(SOCIAL_IDS.partyRefresh).setEmoji("🔄").setStyle(ButtonStyle.Secondary),
  );
}

export function partyCardPayload(party: PartySession, song: Pick<Song, "title" | "url" | "requestedBy"> | null) {
  const settings = party.settings;
  const now = song
    ? `**Suena:** [${escapeMarkdown(song.title, 80)}](${song.url})${song.requestedBy.id ? ` · DJ <@${song.requestedBy.id}>` : ""}`
    : "Esperando la siguiente canción…";
  const card = new EmbedBuilder()
    .setColor(BEMOL_COLOR)
    .setTitle("🎉 Modo fiesta")
    .setDescription(
      `${now}\n\nTurnos por persona · máx. ${settings.maxPerUser} en cola · hasta ${settings.maxSongMinutes} min · ` +
        `${settings.cooldownSeconds} s entre peticiones · ${settings.skipReactionPercent}% de 👎 la salta.\nVota la cola con \`/fiesta votar\`.`,
    );
  return { embeds: [card], components: [partyReactionRow(song ? party.reactionCounts() : undefined)], allowedMentions: NO_MENTIONS };
}

export function partySummaryEmbed(summary: PartyEndSummary): EmbedBuilder {
  const djs = summary.topRequesters.map((dj, i) => `${["🥇", "🥈", "🥉"][i]} <@${dj.userId}> · ${dj.songs}`).join("\n");
  const favorite = summary.crowdFavorite;
  const fav = favorite
    ? `\n\n**Favorita del público:** ${escapeMarkdown(favorite.title, 80)} ` +
      PARTY_REACTIONS.filter((r) => favorite.reactions[r]).map((r) => `${REACTION_EMOJI[r]}${favorite.reactions[r]}`).join(" ")
    : "";
  return new EmbedBuilder()
    .setColor(BEMOL_COLOR)
    .setTitle("🎉 Fin de la fiesta")
    .setDescription(`${count(summary.songsPlayed, "canción", "canciones")} en ${formatDurationWords(summary.durationMs)}.${djs ? `\n\n${djs}` : ""}${fav}`);
}

function ruleOptions(interaction: ChatInputCommandInteraction): Partial<PartySettings> {
  return {
    maxPerUser: interaction.options.getInteger("max_por_persona") ?? undefined,
    maxSongMinutes: interaction.options.getInteger("max_minutos") ?? undefined,
    cooldownSeconds: interaction.options.getInteger("espera_segundos") ?? undefined,
    skipReactionPercent: interaction.options.getInteger("umbral_skip") ?? undefined,
  };
}

const rulesText = (s: PartySettings) =>
  `máx. ${s.maxPerUser} por persona · ${s.maxSongMinutes} min · ${s.cooldownSeconds} s de espera · ${s.skipReactionPercent}% de 👎`;

async function handleParty(interaction: ChatInputCommandInteraction, member: GuildMember): Promise<void> {
  const sub = interaction.options.getSubcommand();
  const guildId = member.guild.id;
  const session = getVoiceSession(guildId);
  const voice = session?.voiceChannel ?? member.voice.channel;

  // Gestionar la fiesta: DJ/admin, o quien esté de verdad en ese canal de voz (sin estar en ninguno, `can` lo daría por "solo").
  const managesHere = isDj(member) || Boolean(voice && member.voice.channelId === voice.id && can(member, "manage", voice));
  if ((sub === "iniciar" || sub === "terminar" || sub === "reglas") && !managesHere) {
    await replyEphemeral(interaction, denialMessage("manage", guildId), ERROR_COLOR);
    return;
  }

  if (sub === "reglas") {
    const settings = clampPartySettings(ruleOptions(interaction), getPartySettings(guildId));
    savePartySettings(guildId, settings, Date.now());
    const party = getParty(guildId);
    if (party) {
      party.settings = settings;
      void partyCards.get(guildId)?.edit(partyCardPayload(party, session?.current ?? null)).catch(() => undefined);
    }
    await replyEphemeral(interaction, `✅ Reglas de la fiesta: ${rulesText(settings)}.`, OK_COLOR);
    return;
  }

  if (sub === "iniciar") {
    if (!member.voice.channel) throw new Error("Métete a un canal de voz para empezar la fiesta.");
    if (quizBusy(guildId)) throw new Error("Hay un quiz en marcha. Termínalo antes de la fiesta.");
    if (getParty(guildId)) throw new Error("Ya hay una fiesta en marcha. Termínala con `/fiesta terminar`.");
    // Las opciones de /fiesta iniciar valen para esta fiesta; /fiesta reglas las guarda para el servidor.
    const settings = clampPartySettings(ruleOptions(interaction), getPartySettings(guildId));
    const player = session ?? (await joinChannel(member.voice.channel, textChannelFrom(interaction)));
    const party = startParty(guildId, member.id, settings, player.queue);
    party.order(player.queue);
    if (player.current) party.trackStarted(player.current);
    await interaction.reply(partyCardPayload(party, player.current));
    const card = await interaction.fetchReply().catch(() => null);
    if (card) partyCards.set(guildId, card);
    void player.refreshPanel();
    return;
  }

  if (sub === "terminar") {
    const summary = endParty(guildId);
    if (!summary) throw new Error("No hay ninguna fiesta en marcha.");
    await retireCard(guildId);
    await interaction.reply({ embeds: [partySummaryEmbed(summary)], allowedMentions: NO_MENTIONS });
    return;
  }

  const party = getParty(guildId);
  if (!party) throw new Error("No hay ninguna fiesta en marcha. Un DJ puede empezarla con `/fiesta iniciar`.");

  if (sub === "estado") {
    await retireCard(guildId);
    await interaction.reply(partyCardPayload(party, party.currentSong ? (session?.current ?? null) : null));
    const card = await interaction.fetchReply().catch(() => null);
    if (card) partyCards.set(guildId, card);
    await interaction.followUp({
      embeds: [note(`Anfitrión: <@${party.hostId}> · ${rulesText(party.settings)}\nTus canciones ya sonadas: ${party.playedBy(member.id)}`)],
      flags: EPHEMERAL,
      allowedMentions: NO_MENTIONS,
    });
    return;
  }

  // votar: solo quien está escuchando la fiesta
  if (!session || !inBotChannel(member)) throw new Error("Para votar tienes que estar en el canal de voz de la fiesta.");
  const position = interaction.options.getInteger("posicion", true);
  const value = interaction.options.getString("voto", true) === "up" ? 1 : -1;
  const vote = party.vote(session.queue, position, member.id, value, listenerCount(guildId));
  let text = vote.withdrawn
    ? `Retiraste tu voto a **${escapeMarkdown(vote.song.title, 80)}**.`
    : `Votaste ${value > 0 ? "👍" : "👎"} **${escapeMarkdown(vote.song.title, 80)}** (saldo ${vote.score}).`;
  const index = session.queue.indexOf(vote.song as Song);
  if (vote.remove && index >= 0) {
    session.remove(index + 1);
    text += "\nLa sala la votó fuera: la quité de la cola.";
  } else {
    party.order(session.queue);
    void session.refreshPanel();
  }
  await replyEphemeral(interaction, text);
}

async function handlePartyButton(interaction: ButtonInteraction, member: GuildMember): Promise<void> {
  const guildId = member.guild.id;
  const party = getParty(guildId);
  if (!party) {
    await interaction.update({ components: [] }).catch(() => undefined);
    return;
  }
  const session = getVoiceSession(guildId);
  const currentSong = party.currentSong ? (session?.current ?? null) : null;
  if (interaction.customId === SOCIAL_IDS.partyRefresh) {
    await interaction.update(partyCardPayload(party, currentSong));
    return;
  }
  const reaction = interaction.customId.slice(SOCIAL_IDS.partyReact.length) as PartyReaction;
  if (!PARTY_REACTIONS.includes(reaction)) return;
  if (!inBotChannel(member)) {
    await replyEphemeral(interaction, "Para reaccionar tienes que estar en el canal de voz de la fiesta.");
    return;
  }
  const result = party.react(member.id, reaction, listenerCount(guildId));
  await interaction.update(partyCardPayload(party, currentSong));
  if (result.skip && session) {
    await session.skip();
    await interaction.followUp({ content: `👎 ${result.downs}/${result.needed}: la sala saltó la canción.`, allowedMentions: NO_MENTIONS }).catch(() => undefined);
  }
}

async function retireCard(guildId: string): Promise<void> {
  const card = partyCards.get(guildId);
  partyCards.delete(guildId);
  await card?.edit({ components: [] }).catch(() => undefined);
}

/* ───────────────────────────── Quiz ───────────────────────────── */

async function handleQuiz(interaction: ChatInputCommandInteraction, member: GuildMember): Promise<void> {
  const sub = interaction.options.getSubcommand();
  const guildId = member.guild.id;
  if (sub === "iniciar") {
    if (getParty(guildId)) throw new Error("Hay una fiesta en marcha. Termínala con `/fiesta terminar` antes del quiz.");
    const session = getVoiceSession(guildId);
    if (session?.current) throw new Error("Ahora suena música. Párala con `/stop` (o espera a que acabe) y empieza el quiz.");
    if (session?.channelId && member.voice.channelId && session.channelId !== member.voice.channelId) {
      throw new Error("Estoy en otro canal de voz.");
    }
    await startQuiz(interaction, member, textChannelFrom(interaction));
    return;
  }
  if (sub === "parar") {
    await stopQuiz(interaction, member);
    return;
  }
  if (sub === "borrar-puntos") {
    const removed = deleteQuizScores(member.id);
    await replyEphemeral(interaction, removed ? "🗑️ Borradas tus puntuaciones del quiz." : "No tenías puntuaciones.", OK_COLOR);
    return;
  }
  // ranking
  const rows = quizLeaderboard(guildId, 10);
  const medals = ["🥇", "🥈", "🥉"];
  const text = rows.length
    ? rows.map((row, i) => `${medals[i] ?? `${i + 1}.`} <@${row.userId}> · **${row.points}** pts · ${row.wins} victorias · ${row.correct}/${row.answered}`).join("\n")
    : "Todavía nadie ha jugado al quiz aquí. ¡Prueba `/quiz iniciar`!";
  await interaction.reply({ embeds: [note(text).setTitle("🏆 Ranking del quiz")], allowedMentions: NO_MENTIONS });
}

/* ───────────────────────────── Mis datos ───────────────────────────── */

function deletionText(result: ReturnType<typeof deleteAllSocialData>): string {
  return (
    `🗑️ Borrado: perfil ${result.profile ? "sí" : "no había"}, ${count(result.plays, "escucha", "escuchas")} de Wrapped, ` +
    `${count(result.quizScores, "puntuación", "puntuaciones")} de quiz y ${count(result.blendInvites, "invitación", "invitaciones")} de Blend. Tus playlists y favoritas siguen intactas.`
  );
}

async function handleMyData(interaction: ChatInputCommandInteraction, member: GuildMember): Promise<void> {
  if (interaction.options.getSubcommand() === "exportar") {
    const data = exportSocialData(member.id);
    const file = new AttachmentBuilder(Buffer.from(JSON.stringify(data, null, 2), "utf8"), { name: "bemol-datos-sociales.json" });
    await interaction.reply({ content: "Todo lo social que Bemol guarda de ti (sin playlists ni favoritas).", files: [file], flags: EPHEMERAL });
    return;
  }
  await interaction.reply({
    embeds: [note("¿Borrar todo lo social (Wrapped, perfil, quiz e invitaciones de Blend)? Tus playlists y favoritas no se tocan.", ERROR_COLOR)],
    components: [confirmRow(SOCIAL_IDS.dataDeleteConfirm, SOCIAL_IDS.dataDeleteCancel, "Sí, borrar todo")],
    flags: EPHEMERAL,
  });
}

/* ───────────────────────────── Arranque ───────────────────────────── */

let initialized = false;

async function sessionChannel(client: Client, guildId: string) {
  const id = getVoiceSession(guildId)?.textChannelId ?? partyCards.get(guildId)?.channelId;
  if (!id) return null;
  const channel = await client.channels.fetch(id).catch(() => null);
  return channel?.isTextBased() && !channel.isDMBased() && "send" in channel ? channel : null;
}

/** Conecta los avisos de los ganchos con Discord y arranca la limpieza diaria. Idempotente. */
export function initSocial(client: Client): void {
  if (initialized) return;
  initialized = true;
  setSocialSink({
    notice: (guildId, text) => {
      void sessionChannel(client, guildId).then(async (channel) => {
        const sent = await channel?.send({ embeds: [note(text, MUTED_COLOR)], allowedMentions: NO_MENTIONS }).catch(() => null);
        if (sent) setTimeout(() => void sent.delete().catch(() => undefined), 15_000).unref();
      });
    },
    partyTrack: (guildId, party, song) => {
      const card = partyCards.get(guildId);
      if (card) void card.edit(partyCardPayload(party, song)).catch(() => partyCards.delete(guildId));
    },
    partyEnded: (guildId, summary) => {
      // sessionChannel mira la tarjeta antes de retirarla: el resumen sale donde estaba la fiesta.
      void sessionChannel(client, guildId).then(async (channel) => {
        await retireCard(guildId);
        await channel?.send({ embeds: [partySummaryEmbed(summary)], allowedMentions: NO_MENTIONS }).catch(() => undefined);
      });
    },
  });
  // Al salir del canal se corta también la sala de espera del quiz, no solo la partida.
  socialEvents.on("sessionEnded", (guildId) => abortQuiz(guildId));
  startSocialMaintenance();
}
