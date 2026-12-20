import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type GuildMember,
  type GuildTextBasedChannel,
} from "discord.js";
import { getVoiceSession } from "../audio/registry.js";
import type { TrackStream } from "../audio/musicPlayer.js";
import type { ClipOptions } from "../audio/socialClipArgs.js";
import { createQuizClip } from "../audio/socialQuizClip.js";
import { findPlaylist, listFavorites, playlistTracks, toLibrarySong, type LibrarySong } from "../db/library.js";
import { joinChannel } from "../discord/playback.js";
import { can, isDj } from "../discord/permissions.js";
import { BEMOL_COLOR, ERROR_COLOR, OK_COLOR } from "../discord/embeds.js";
import { SOCIAL_IDS } from "./socialCommands.js";
import { QUIZ, QuizGame, buildQuizPool, getQuiz, registerQuiz, unregisterQuiz, type RoundResult } from "./socialQuiz.js";
import { count, escapeMarkdown, songArtist } from "./socialText.js";

/* ───────────────────────────── Audio ───────────────────────────── */

/** Lo que el quiz necesita del canal de voz: preparar un fragmento y sonarlo. */
export type QuizVoice = {
  prepare(song: LibrarySong, clip: ClipOptions): Promise<TrackStream>;
  play(stream: TrackStream, maxMs: number, signal: AbortSignal): Promise<void>;
};

export type QuizVoiceProvider = (member: GuildMember, textChannel: GuildTextBasedChannel | null) => Promise<QuizVoice>;

/** Método que `GuildPlayer` debe tener para sonar fragmentos (ver SOCIAL-INTEGRATION.md). */
type OverlayCapable = {
  playOverlay?: (stream: TrackStream, maxMs: number, signal?: AbortSignal) => Promise<void>;
  volumePercent?: number;
};

const defaultProvider: QuizVoiceProvider = async (member, textChannel) => {
  const channel = member.voice.channel;
  if (!channel) throw new Error("Métete a un canal de voz para jugar.");
  const player = (await joinChannel(channel, textChannel)) as unknown as OverlayCapable;
  const playOverlay = player.playOverlay?.bind(player);
  if (!playOverlay) {
    throw new Error("El audio del quiz todavía no está conectado al reproductor (falta `GuildPlayer.playOverlay`).");
  }
  const volume = Math.max(0.3, (player.volumePercent ?? 80) / 100);
  return {
    prepare: (song, clip) => createQuizClip(song, clip, volume),
    play: (stream, maxMs, signal) => playOverlay(stream, maxMs, signal),
  };
};

let voiceProvider: QuizVoiceProvider = defaultProvider;

/** Para cambiar cómo suena el quiz (o simularlo). */
export function setQuizVoiceProvider(provider: QuizVoiceProvider | null): void {
  voiceProvider = provider ?? defaultProvider;
}

/* ───────────────────────────── Estado ───────────────────────────── */

const LOBBY_MS = 30_000;
const REVEAL_PAUSE_MS = 5_000;

type QuizSource = "favoritos" | "playlist" | "cola";

type Lobby = {
  hostId: string;
  source: QuizSource;
  joined: Set<string>;
  contributors: Set<string>;
  begin: (go: boolean) => void;
};

type Live = { abort: AbortController; wake: (() => void) | null };

const lobbies = new Map<string, Lobby>();
const live = new Map<string, Live>();

/** Corta el quiz (o la sala de espera) de ese servidor; p. ej. cuando Bemol sale del canal. */
export function abortQuiz(guildId: string): void {
  lobbies.get(guildId)?.begin(false);
  live.get(guildId)?.abort.abort();
}

/**
 * Quién puede empezar, cancelar o parar un quiz ajeno: su anfitrión, un DJ/admin o
 * quien esté de verdad en el canal de voz del quiz y pueda gestionarlo ahí. Sin canal
 * de voz, `can(member, "manage", null)` lo daría por "solo con el bot"; aquí no.
 */
export function canControlQuiz(member: GuildMember, hostId: string): boolean {
  if (member.id === hostId || isDj(member)) return true;
  const channel = getVoiceSession(member.guild.id)?.voiceChannel ?? member.voice.channel;
  return Boolean(channel && member.voice.channelId === channel.id && can(member, "manage", channel));
}

export function quizBusy(guildId: string): boolean {
  return lobbies.has(guildId) || live.has(guildId) || Boolean(getQuiz(guildId));
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
  });

/* ───────────────────────────── Inicio ───────────────────────────── */

export async function startQuiz(interaction: ChatInputCommandInteraction, member: GuildMember, textChannel: GuildTextBasedChannel | null): Promise<void> {
  const guildId = member.guild.id;
  if (quizBusy(guildId)) {
    await interaction.reply({ content: "Ya hay un quiz en marcha aquí. Páralo con `/quiz parar`.", flags: MessageFlags.Ephemeral });
    return;
  }
  if (!member.voice.channel) {
    await interaction.reply({ content: "Métete a un canal de voz para jugar.", flags: MessageFlags.Ephemeral });
    return;
  }
  if (!textChannel) {
    await interaction.reply({ content: "Usa el quiz en un canal de texto del servidor.", flags: MessageFlags.Ephemeral });
    return;
  }

  const source = (interaction.options.getString("fuente") ?? "favoritos") as QuizSource;
  const rounds = interaction.options.getInteger("rondas") ?? QUIZ.defaultRounds;
  const clipMs = (interaction.options.getInteger("segundos") ?? QUIZ.clipMs / 1000) * 1000;
  let fixedSongs: LibrarySong[] = [];

  if (source === "playlist") {
    const name = interaction.options.getString("playlist") ?? "";
    const playlist = findPlaylist(member.id, name);
    if (!playlist) {
      await interaction.reply({ content: `No tienes ninguna playlist llamada **${name || "(sin nombre)"}**.`, flags: MessageFlags.Ephemeral });
      return;
    }
    fixedSongs = playlistTracks(playlist.id);
  } else if (source === "cola") {
    const session = getVoiceSession(guildId);
    fixedSongs = [...(session?.history ?? []), ...(session?.current ? [session.current] : []), ...(session?.queue ?? [])].map(toLibrarySong);
  }

  if (source !== "favoritos" && buildQuizPool([fixedSongs], clipMs).length < QUIZ.minPool) {
    await interaction.reply({
      content: `Esa fuente no tiene suficientes canciones (mínimo ${QUIZ.minPool} distintas que no sean directos).`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const lobby: Lobby = { hostId: member.id, source, joined: new Set([member.id]), contributors: new Set(), begin: () => undefined };
  if (source === "favoritos") lobby.contributors.add(member.id);
  const go = new Promise<boolean>((resolve) => (lobby.begin = resolve));
  lobbies.set(guildId, lobby);
  const timer = setTimeout(() => lobby.begin(true), LOBBY_MS);

  const reply = await interaction.reply({ embeds: [lobbyEmbed(lobby, rounds, clipMs)], components: [lobbyButtons(source)], withResponse: true });
  const lobbyMessage = reply.resource?.message ?? null;
  const started = await go;
  clearTimeout(timer);
  lobbies.delete(guildId);

  if (!started) {
    await lobbyMessage?.edit({ embeds: [note("Quiz cancelado.", ERROR_COLOR)], components: [] }).catch(() => undefined);
    return;
  }

  const sources = source === "favoritos" ? [...lobby.contributors].map((id) => listFavorites(id)) : [fixedSongs];
  const pool = buildQuizPool(sources, clipMs);
  let game: QuizGame;
  try {
    game = new QuizGame({ guildId, hostId: member.id, pool, settings: { rounds, clipMs } });
  } catch (error) {
    const hint = source === "favoritos" ? " Que se una más gente aportando favoritas o usa otra fuente." : "";
    await lobbyMessage
      ?.edit({ embeds: [note(`${error instanceof Error ? error.message : "No pude preparar el quiz."}${hint}`, ERROR_COLOR)], components: [] })
      .catch(() => undefined);
    return;
  }
  for (const id of lobby.joined) game.join(id);
  await lobbyMessage?.edit({ embeds: [lobbyEmbed(lobby, game.settings.rounds, clipMs, true)], components: [] }).catch(() => undefined);

  let voice: QuizVoice;
  try {
    voice = await voiceProvider(member, textChannel);
  } catch (error) {
    await textChannel.send({ embeds: [note(error instanceof Error ? error.message : "No pude entrar al canal de voz.", ERROR_COLOR)] }).catch(() => undefined);
    return;
  }

  registerQuiz(game);
  const state: Live = { abort: new AbortController(), wake: null };
  live.set(guildId, state);
  try {
    await runRounds(game, voice, textChannel, state);
    const aborted = state.abort.signal.aborted;
    const final = game.finish({ persist: !aborted && game.roundsPlayed > 0 });
    await textChannel.send({ embeds: [finalEmbed(final.standings, final.winners, aborted, game.roundsPlayed, game.settings.rounds)] }).catch(() => undefined);
  } catch (error) {
    console.error("[quiz] la partida falló", error);
    await textChannel.send({ embeds: [note("El quiz se interrumpió por un error.", ERROR_COLOR)] }).catch(() => undefined);
  } finally {
    live.delete(guildId);
    unregisterQuiz(guildId);
  }
}

async function runRounds(game: QuizGame, voice: QuizVoice, channel: GuildTextBasedChannel, state: Live): Promise<void> {
  const { signal } = state.abort;
  while (!game.isOver && !signal.aborted) {
    const round = game.startRound();
    let stream: TrackStream | null = null;
    try {
      stream = await voice.prepare(round.song, { offsetMs: round.offsetMs, durationMs: game.settings.clipMs });
    } catch (error) {
      console.warn("[quiz] no pude preparar el fragmento", round.song.title, error);
    }
    if (signal.aborted) {
      stream?.destroy();
      break;
    }

    const message = await channel
      .send({ embeds: [roundEmbed(game, stream === null)], components: answerRows(round.index, round.choices.map((choice) => choice.label)) })
      .catch(() => null);
    game.restartClock();

    const everyone = new Promise<void>((resolve) => (state.wake = resolve));
    const audio = stream ? voice.play(stream, game.settings.clipMs, signal).catch(() => undefined) : Promise.resolve();
    await Promise.race([sleep(game.settings.answerMs, signal), everyone]);
    state.wake = null;
    const result = game.closeRound();
    await audio;
    await message?.edit({ embeds: [revealEmbed(game, result)], components: answerRows(round.index, round.choices.map((c) => c.label), round.correctIndex) }).catch(() => undefined);
    if (!game.isOver) await sleep(REVEAL_PAUSE_MS, signal);
  }
}

/* ───────────────────────────── Botones ───────────────────────────── */

export async function handleQuizButton(interaction: ButtonInteraction, member: GuildMember): Promise<boolean> {
  const id = interaction.customId;
  const guildId = member.guild.id;

  if (id === SOCIAL_IDS.quizJoin || id === SOCIAL_IDS.quizJoinFavorites || id === SOCIAL_IDS.quizStart || id === SOCIAL_IDS.quizCancel) {
    const lobby = lobbies.get(guildId);
    if (!lobby) {
      await interaction.reply({ content: "Ese quiz ya empezó o se canceló.", flags: MessageFlags.Ephemeral });
      return true;
    }
    if (id === SOCIAL_IDS.quizStart || id === SOCIAL_IDS.quizCancel) {
      if (!canControlQuiz(member, lobby.hostId)) {
        await interaction.reply({ content: "Solo quien abrió el quiz puede hacer eso.", flags: MessageFlags.Ephemeral });
        return true;
      }
      await interaction.deferUpdate();
      lobby.begin(id === SOCIAL_IDS.quizStart);
      return true;
    }
    lobby.joined.add(member.id);
    if (id === SOCIAL_IDS.quizJoinFavorites) lobby.contributors.add(member.id);
    await interaction.update({ embeds: [lobbyEmbed(lobby)] });
    return true;
  }

  const match = id.slice(SOCIAL_IDS.quizAnswer.length).match(/^(\d+):(\d+)$/);
  if (!id.startsWith(SOCIAL_IDS.quizAnswer) || !match) return false;
  const game = getQuiz(guildId);
  const round = game?.currentRound;
  if (!game || !round || round.index !== Number(match[1])) {
    await interaction.reply({ content: "Esa ronda ya terminó.", flags: MessageFlags.Ephemeral });
    return true;
  }
  const verdict = game.answer(member.id, Number(match[2]));
  await interaction.reply({
    content: verdict.accepted ? `📝 Respuesta guardada: **${round.choices[Number(match[2])]!.label}**` : verdict.reason!,
    flags: MessageFlags.Ephemeral,
  });
  if (verdict.accepted && game.allAnswered()) live.get(guildId)?.wake?.();
  return true;
}

/** Respuesta escrita (opcional): devuelve true si el mensaje era una respuesta al quiz. */
export function handleQuizText(guildId: string, userId: string, text: string): { handled: boolean; accepted: boolean } {
  const game = getQuiz(guildId);
  if (!game?.currentRound || !text.trim()) return { handled: false, accepted: false };
  const verdict = game.answerText(userId, text);
  if (verdict.accepted && game.allAnswered()) live.get(guildId)?.wake?.();
  return { handled: true, accepted: verdict.accepted };
}

export async function stopQuiz(interaction: ChatInputCommandInteraction, member: GuildMember): Promise<void> {
  const guildId = member.guild.id;
  const lobby = lobbies.get(guildId);
  const game = getQuiz(guildId);
  const hostId = lobby?.hostId ?? game?.hostId;
  if (!hostId) {
    await interaction.reply({ content: "No hay ningún quiz en marcha.", flags: MessageFlags.Ephemeral });
    return;
  }
  if (!canControlQuiz(member, hostId)) {
    await interaction.reply({ content: "Solo quien empezó el quiz o un DJ puede pararlo.", flags: MessageFlags.Ephemeral });
    return;
  }
  lobby?.begin(false);
  live.get(guildId)?.abort.abort();
  await interaction.reply({ content: "⏹️ Quiz parado. No se suman puntos al ranking." });
}

/* ───────────────────────────── Vista ───────────────────────────── */

const LETTERS = ["🇦", "🇧", "🇨", "🇩", "🇪"];

function note(text: string, color = BEMOL_COLOR): EmbedBuilder {
  return new EmbedBuilder().setColor(color).setDescription(text);
}

function lobbyEmbed(lobby: Lobby, rounds?: number, clipMs?: number, closed = false): EmbedBuilder {
  const players = [...lobby.joined].map((id) => `<@${id}>${lobby.contributors.has(id) ? " ❤️" : ""}`).join(" · ");
  const sourceText =
    lobby.source === "favoritos"
      ? "las favoritas de quien pulse **❤️ Unirme y aportar mis favoritas**"
      : lobby.source === "playlist"
        ? "una playlist del anfitrión"
        : "la cola y el historial de esta sesión";
  const embed = new EmbedBuilder()
    .setColor(BEMOL_COLOR)
    .setAuthor({ name: "🎵  Quiz de fragmentos" })
    .setDescription(
      [
        closed ? "**¡Empezamos!** Preparad los oídos 🎧" : `Empieza en **${LOBBY_MS / 1000} s** o cuando el anfitrión pulse **Empezar**.`,
        `Canciones: ${sourceText}.`,
        "Suena un trozo y eliges la opción correcta: cuanto antes aciertes, más puntos.",
      ].join("\n"),
    )
    .addFields({ name: `Jugadores (${lobby.joined.size})`, value: players.slice(0, 1024) || "—" });
  if (rounds) embed.setFooter({ text: `${count(rounds, "ronda", "rondas")}${clipMs ? ` · fragmentos de ${clipMs / 1000} s` : ""}` });
  return embed;
}

function lobbyButtons(source: QuizSource): ActionRowBuilder<ButtonBuilder> {
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(SOCIAL_IDS.quizJoin).setEmoji("🙋").setLabel("Unirme").setStyle(ButtonStyle.Primary),
  );
  if (source === "favoritos") {
    row.addComponents(
      new ButtonBuilder().setCustomId(SOCIAL_IDS.quizJoinFavorites).setEmoji("❤️").setLabel("Unirme y aportar mis favoritas").setStyle(ButtonStyle.Secondary),
    );
  }
  return row.addComponents(
    new ButtonBuilder().setCustomId(SOCIAL_IDS.quizStart).setEmoji("▶️").setLabel("Empezar").setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(SOCIAL_IDS.quizCancel).setLabel("Cancelar").setStyle(ButtonStyle.Danger),
  );
}

export function answerRows(roundIndex: number, labels: string[], correctIndex?: number): ActionRowBuilder<ButtonBuilder>[] {
  const row = new ActionRowBuilder<ButtonBuilder>();
  labels.slice(0, 5).forEach((label, index) => {
    const button = new ButtonBuilder()
      .setCustomId(`${SOCIAL_IDS.quizAnswer}${roundIndex}:${index}`)
      .setEmoji(LETTERS[index]!)
      .setLabel(label.slice(0, 80))
      .setStyle(correctIndex === undefined ? ButtonStyle.Secondary : index === correctIndex ? ButtonStyle.Success : ButtonStyle.Secondary)
      .setDisabled(correctIndex !== undefined);
    row.addComponents(button);
  });
  return [row];
}

function roundEmbed(game: QuizGame, silent: boolean): EmbedBuilder {
  const round = game.currentRound!;
  return new EmbedBuilder()
    .setColor(BEMOL_COLOR)
    .setAuthor({ name: `🎵  Ronda ${round.index} de ${round.total}` })
    .setDescription(
      silent
        ? "⚠️ No pude cargar el audio de esta ronda: ¡a ver quién la adivina solo con las opciones!"
        : `🎧 Escuchad… tenéis **${Math.round(game.settings.answerMs / 1000)} s** para elegir.`,
    )
    .setFooter({ text: `${count(game.playerIds.length, "jugador", "jugadores")} · pulsa una opción (solo cuenta la primera)` });
}

function revealEmbed(game: QuizGame, result: RoundResult): EmbedBuilder {
  const song = result.round.song;
  const lines = result.answers.map((answer) =>
    answer.correct ? `✅ <@${answer.userId}> **+${answer.points}** · ${(answer.elapsedMs / 1000).toFixed(1)} s` : `❌ <@${answer.userId}>`,
  );
  const top = game
    .standings()
    .slice(0, 3)
    .map((player, index) => `${["🥇", "🥈", "🥉"][index]} <@${player.userId}> ${player.points}`)
    .join("  ");
  return new EmbedBuilder()
    .setColor(OK_COLOR)
    .setAuthor({ name: `🎵  Ronda ${result.round.index} de ${result.round.total}` })
    .setTitle(escapeMarkdown(song.title, 200))
    .setURL(song.url)
    .setDescription([`de **${escapeMarkdown(songArtist(song))}**`, "", ...(lines.length ? lines : ["Nadie respondió 🤐"])].join("\n").slice(0, 4000))
    .addFields({ name: "Clasificación", value: top || "Sin puntos todavía" });
}

function finalEmbed(standings: ReturnType<QuizGame["standings"]>, winners: string[], aborted: boolean, played: number, total: number): EmbedBuilder {
  const medals = ["🥇", "🥈", "🥉"];
  const lines = standings
    .slice(0, 10)
    .map((player, index) => `${medals[index] ?? `\`${index + 1}.\``} <@${player.userId}> · **${player.points}** pts · ${player.correct}/${played} aciertos · racha ${player.bestStreak}`);
  return new EmbedBuilder()
    .setColor(aborted ? ERROR_COLOR : OK_COLOR)
    .setAuthor({ name: aborted ? "🎵  Quiz interrumpido" : "🎵  ¡Fin del quiz!" })
    .setDescription(
      [
        winners.length && !aborted ? `🏆 ${winners.map((id) => `<@${id}>`).join(" y ")} ${winners.length > 1 ? "ganan" : "gana"}.` : null,
        ...lines,
        "",
        aborted ? `Se jugaron ${played} de ${total} rondas; no cuentan para el ranking.` : "Los puntos se suman a `/quiz ranking`.",
      ]
        .filter((line) => line !== null)
        .join("\n"),
    );
}
