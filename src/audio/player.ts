import {
  AudioPlayerStatus,
  VoiceConnectionDisconnectReason,
  VoiceConnectionStatus,
  createAudioPlayer,
  joinVoiceChannel,
  type AudioPlayer,
  type VoiceConnection,
} from "@discordjs/voice";
import {
  type Guild,
  type GuildTextBasedChannel,
  type Message,
  type VoiceBasedChannel,
} from "discord.js";
import type { GuildMember } from "discord.js";
import { config } from "../config.js";
import {
  effectiveEmptyLeaveMs,
  effectiveIdleLeaveMs,
  effectiveVolume,
  getGuildSettings,
} from "../db/guildSettings.js";
import { deleteSession, saveSession, type SessionSnapshot } from "../db/sessions.js";
import { getMusicTextChannel } from "../discord/channels.js";
import { isDj, listeners } from "../discord/permissions.js";
import { errorEmbed, farewellEmbed, panelMovedEmbed, panelNotice, playerPanel } from "../discord/embeds.js";
import { editPlayerPanel } from "../discord/cover.js";
import { musicEmoji, setVoiceStatus, statusText } from "../discord/voiceStatus.js";
import { isRequestChannel, requestChannelIdOf, setRequestHeaderIdle, updateRequestHeader } from "../discord/requestChannel.js";
import {
  createTrackStream,
  resolveTracks,
  streamSong,
  type Requester,
  type Song,
  type TrackStream,
} from "./musicPlayer.js";
import type { LoopMode } from "./types.js";
import { fetchMix } from "./autoplay.js";
import { historyFor, type PlayHistory } from "./history.js";
import { findDuplicate, isAutoplaySong, moveInQueue, pushRequested, splitDuplicates } from "./queueTools.js";
import { SleepTimer } from "./sleepTimer.js";
import { planAutoplay } from "./smartAutoplay.js";
import { formatDurationWords } from "../util/time.js";
import { waitForStatus } from "./waitForStatus.js";
import { playClipOnConnection } from "./socialQuizClip.js";
import {
  socialAfterEnqueue,
  socialFilterEnqueue,
  socialPlayerDestroyed,
  socialQueueChanged,
  socialTrackEnded,
  socialTrackStarted,
  type SocialPlayerContext,
} from "../social/socialHooks.js";

type PlayerOptions = {
  channel: VoiceBasedChannel;
  textChannel: GuildTextBasedChannel | null;
  onDestroyed?: () => void;
};

export type PlayResult = {
  started: boolean;
  songs: Song[];
  playlistTitle?: string;
  /** Canciones de una lista externa que siguen importándose en segundo plano. */
  pendingCount?: number;
  /** Canciones descartadas por estar ya sonando o en la cola. */
  duplicates?: number;
  /** Con `next`: canciones que ya estaban en la cola y se subieron al principio. */
  moved?: number;
};

export type EnqueueOptions = {
  /** Poner al principio de la cola (suena justo después de la actual). */
  next?: boolean;
  /** Descartar las que ya suenan o están en la cola. */
  dedupe?: boolean;
};

export type LeaveReason = "idle" | "empty" | "manual" | "moved" | "disconnected" | "shutdown";

/** Marca de la emisora que suena sola en modo 24/7, para distinguirla de una pedida a mano. */
const FALLBACK_MARK = "24/7";
/** Si la emisora de fondo se corta antes de esto, no la reintentamos en bucle. */
const FALLBACK_RETRY_MS = 30_000;

const PANEL_REFRESH_MS = 12_000;

/** Una canción que termina antes de esto sin que nadie la saltara cuenta como fallo (YouTube no la entregó). */
const FAILED_TRACK_MS = 3_000;
/** Tras tantos fallos seguidos paramos y avisamos, en vez de recorrer la cola sin que suene nada. */
const MAX_CONSECUTIVE_FAILURES = 3;
const ADOPTION_GRACE_MS = 10_000;

export class GuildPlayer {
  readonly guildId: string;
  private readonly guild: Guild;
  private connection: VoiceConnection;
  private player: AudioPlayer;
  private onDestroyed?: () => void;
  private destroyed = false;
  private stream: TrackStream | null = null;
  private skipRequested = false;
  /** Se paró a propósito (/stop): no arrancar autoplay. */
  private stopRequested = false;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private emptyTimer: ReturnType<typeof setTimeout> | null = null;
  private panelTimer: ReturnType<typeof setInterval> | null = null;
  private panel: Message | null = null;
  /** Mientras está armado no publicamos panel: quien llamó a playQuery va a adoptar su respuesta como panel. */
  private adoptionPending: ReturnType<typeof setTimeout> | null = null;
  private textChannel: GuildTextBasedChannel | null;
  private volume: number;
  private loopMode: LoopMode = "off";
  /** Votos para saltar la canción actual (ids de usuario). Se vacía al cambiar de canción. */
  private skipVotes = new Set<string>();
  /** Cuándo arrancó por última vez la emisora de fondo (para no reintentarla en bucle). */
  private lastFallbackAt = 0;
  /** Canciones seguidas que terminaron casi al instante sin que nadie las saltara. */
  private consecutiveFailures = 0;
  /** La canción actual terminó por un skip pedido (no por /stop ni "anterior"). */
  private userSkipped = false;
  /** Canciones que un salto múltiple se llevó por delante: con "repetir cola" vuelven al final. */
  private skippedOver: Song[] = [];
  /** El autoplay está buscando qué poner (no suena nada, pero va a sonar). */
  private autoplayPending = false;
  readonly sleepTimer = new SleepTimer(() => void this.onSleep());

  current: Song | null = null;
  readonly queue: Song[] = [];
  readonly history: Song[] = [];

  constructor(options: PlayerOptions) {
    this.guild = options.channel.guild;
    this.guildId = this.guild.id;
    this.textChannel = options.textChannel;
    this.onDestroyed = options.onDestroyed;
    this.volume = effectiveVolume(getGuildSettings(this.guildId)) / 100;
    this.player = createAudioPlayer();
    this.connection = joinVoiceChannel({
      channelId: options.channel.id,
      guildId: this.guild.id,
      adapterCreator: this.guild.voiceAdapterCreator,
      selfDeaf: true,
      selfMute: false,
      daveEncryption: config.daveEncryption,
      debug: config.voiceDebug,
    });
    if (config.voiceDebug) {
      this.connection.on("debug", (message) => console.log(`[voice:debug] ${message.slice(0, 300)}`));
      this.player.on("debug", (message) => console.log(`[player:debug] ${message.slice(0, 300)}`));
    }
    console.log(
      `[voice] audio: ${config.opusBitrateKbps} kbps · FEC ${config.opusFec ? "sí" : "no"} · DAVE ${config.daveEncryption ? "sí" : "no"}`,
    );

    this.connection.subscribe(this.player);
    this.connection.on("error", (error) => console.error("[voice] connection", error));
    this.connection.on("stateChange", (oldState, newState) => {
      if (oldState.status === newState.status) return;
      console.log(`[voice] ${oldState.status} -> ${newState.status}`);
      if (newState.status === VoiceConnectionStatus.Ready) {
        // Útil para diagnosticar latencia/pérdida hacia el servidor de voz de Discord.
        const net = newState.networking.state as { connectionOptions?: { endpoint?: string } };
        console.log(`[voice] servidor de voz: ${net.connectionOptions?.endpoint ?? "desconocido"}`);
      }
      if (newState.status === VoiceConnectionStatus.Disconnected) {
        void this.handleDisconnect(newState.reason, "closeCode" in newState ? newState.closeCode : undefined);
      }
      if (newState.status === VoiceConnectionStatus.Destroyed) {
        void this.destroy("disconnected");
      }
    });
    this.player.on("error", (error) => console.error("[voice] player", error));
    this.player.on("stateChange", (oldState, newState) => {
      if (oldState.status === newState.status) return;
      if (newState.status === AudioPlayerStatus.Buffering || newState.status === AudioPlayerStatus.AutoPaused) {
        console.warn(`[audio] reproductor en ${newState.status} (${oldState.status} -> ${newState.status})`);
      }
      if (oldState.status !== AudioPlayerStatus.Idle && newState.status === AudioPlayerStatus.Idle) {
        void this.onTrackEnd(oldState.resource.playbackDuration);
      }
    });
  }

  /**
   * Estado del canal de voz (línea bajo el nombre del canal): la canción que
   * suena, con el emoji violeta de Bemol; vacío cuando no suena nada.
   */
  private async syncVoiceStatus(): Promise<void> {
    const channelId = this.channelId;
    if (!channelId) return;
    const song = this.current;
    if (!song || this.destroyed) {
      await setVoiceStatus(this.guild.client, channelId, "");
      return;
    }
    const emoji = this.paused ? "" : await musicEmoji(this.guild.client);
    await setVoiceStatus(this.guild.client, channelId, `${emoji} ${statusText(song, this.paused)}`.trim());
  }

  /* ───────── Monitor de calidad: tramas enviadas frente al reloj y retraso del bucle ───────── */

  private monitorTimer: ReturnType<typeof setInterval> | null = null;
  private lagProbe: ReturnType<typeof setInterval> | null = null;
  private lagProbeLast = 0;
  private maxLagMs = 0;
  private trackStartedAt = 0;

  private startMonitor(): void {
    this.trackStartedAt = Date.now();
    this.maxLagMs = 0;
    if (this.lagProbe) return;
    this.lagProbeLast = performance.now();
    this.lagProbe = setInterval(() => {
      const now = performance.now();
      const lag = now - this.lagProbeLast - 20;
      this.lagProbeLast = now;
      if (lag > this.maxLagMs) this.maxLagMs = lag;
    }, 20);
    this.monitorTimer = setInterval(() => this.reportHealth(), 10_000);
  }

  private stopMonitor(): void {
    if (this.lagProbe) clearInterval(this.lagProbe);
    if (this.monitorTimer) clearInterval(this.monitorTimer);
    this.lagProbe = null;
    this.monitorTimer = null;
  }

  private reportHealth(): void {
    this.saveSession();
    if (this.player.state.status === AudioPlayerStatus.Idle || !this.current) return;
    const sentMs = this.player.state.resource.playbackDuration;
    const wallMs = Date.now() - this.trackStartedAt;
    const lostPct = wallMs > 0 ? Math.max(0, ((wallMs - sentMs) / wallMs) * 100) : 0;
    const paused = this.paused ? " (en pausa)" : "";
    console.log(
      `[audio] ${(sentMs / 1000).toFixed(1)}s enviados en ${(wallMs / 1000).toFixed(1)}s de reloj · ` +
        `déficit ${lostPct.toFixed(1)}% · lag máx ${this.maxLagMs.toFixed(0)} ms · ` +
        `estado ${this.player.state.status}${paused}`,
    );
    this.maxLagMs = 0;
  }

  get channelId(): string | null {
    return this.connection.joinConfig.channelId ?? null;
  }

  get voiceChannel(): VoiceBasedChannel | null {
    const id = this.channelId;
    const channel = id ? this.guild.channels.cache.get(id) : null;
    return channel?.isVoiceBased() ? channel : null;
  }

  get textChannelId(): string | null {
    return this.textChannel?.id ?? null;
  }

  get channelName(): string | null {
    const id = this.channelId;
    const channel = id ? this.guild.channels.cache.get(id) : null;
    return channel?.name ?? null;
  }

  get panelMessageId(): string | null {
    return this.panel?.id ?? null;
  }

  /** ¿El chat de esta sesión es el canal de música del servidor? */
  get inRequestChannel(): boolean {
    return isRequestChannel(this.guildId, this.textChannel?.id);
  }

  /** ¿Ese mensaje es un panel vivo (el normal o el fijo del canal de música)? */
  isLivePanel(messageId: string): boolean {
    return messageId === this.panel?.id || messageId === getGuildSettings(this.guildId).requestPanelMessageId;
  }

  get guildName(): string {
    return this.guild.name;
  }

  get loop(): LoopMode {
    return this.loopMode;
  }

  get volumePercent(): number {
    return Math.round(this.volume * 100);
  }

  get paused(): boolean {
    return (
      this.player.state.status === AudioPlayerStatus.Paused ||
      this.player.state.status === AudioPlayerStatus.AutoPaused
    );
  }

  get playing(): boolean {
    return this.player.state.status !== AudioPlayerStatus.Idle;
  }

  get playbackPositionMs(): number {
    if (this.player.state.status === AudioPlayerStatus.Idle) return 0;
    return this.player.state.resource.playbackDuration;
  }

  /** Historial consultable del servidor (sobrevive a salir y volver al canal). */
  get playHistory(): PlayHistory {
    return historyFor(this.guildId);
  }

  /** ¿Lo que suena es la emisora de fondo del modo 24/7? */
  get playingFallbackRadio(): boolean {
    return this.current?.kind === "stream" && this.current.via === FALLBACK_MARK;
  }

  /**
   * Wrapped: la canción cortada por /stop o al salir del canal también cuenta.
   * Hay que llamarlo antes de vaciar `current`: después, onTrackEnd ya no la ve
   * (y por eso tampoco se apunta dos veces).
   */
  private recordSocialCutoff(): void {
    const song = this.current;
    if (!song || this.player.state.status === AudioPlayerStatus.Idle) return;
    socialTrackEnded(this.socialContext(), song, this.player.state.resource.playbackDuration);
  }

  /** Lo que necesitan los ganchos sociales (Bemol 3.0). */
  private socialContext(): SocialPlayerContext {
    return { guildId: this.guildId, queue: this.queue, listenerIds: () => listeners(this.voiceChannel).map((member) => member.id) };
  }

  /**
   * Suena un fragmento (quiz) con un reproductor aparte, sin tocar la cola ni
   * la canción actual; al acabar vuelve a conectar el reproductor principal.
   */
  async playOverlay(stream: TrackStream, maxMs: number, signal?: AbortSignal): Promise<void> {
    if (this.destroyed) {
      stream.destroy();
      return;
    }
    const resume = this.playing && !this.paused;
    if (resume) this.player.pause(true);
    try {
      await playClipOnConnection(this.connection, stream, maxMs, signal);
    } finally {
      if (!this.destroyed && this.connection.state.status !== VoiceConnectionStatus.Destroyed) {
        this.connection.subscribe(this.player);
        if (resume) this.player.unpause();
      }
    }
  }

  get queueDurationMs(): number {
    return this.queue.reduce((sum, song) => sum + (song.durationMs || 0), 0);
  }

  async ready(): Promise<void> {
    if (this.connection.state.status === VoiceConnectionStatus.Ready) return;
    await waitForStatus(this.connection, VoiceConnectionStatus.Ready, 45_000);
  }

  isConnectedTo(channelId: string): boolean {
    return (
      !this.destroyed &&
      this.connection.joinConfig.channelId === channelId &&
      this.connection.state.status !== VoiceConnectionStatus.Destroyed
    );
  }

  setTextChannel(channel: GuildTextBasedChannel | null): void {
    if (channel) this.textChannel = channel;
  }

  /**
   * Resuelve y encola. Con `adoptPanel`, si la reproducción arranca con esta
   * petición no se publica un panel aparte: quien llama debe pasar su mensaje
   * de respuesta a `adoptPanel()` para que ese mensaje sea el panel.
   */
  async playQuery(
    query: string,
    requestedBy: Requester,
    options: { adoptPanel?: boolean; next?: boolean } = {},
  ): Promise<PlayResult> {
    const { songs, playlistTitle, pending, pendingCount } = await resolveTracks(query, requestedBy);
    const willStart = !this.current && !this.playing;
    if (options.adoptPanel && willStart) this.expectAdoption();
    try {
      const result = await this.enqueue(songs, playlistTitle, { next: options.next, dedupe: true });
      if (pending) void this.importInBackground(pending);
      return { ...result, pendingCount };
    } catch (error) {
      this.cancelAdoption();
      throw error;
    }
  }

  /** Va añadiendo a la cola los lotes de una lista externa mientras ya suena la música. */
  private async importInBackground(pending: AsyncGenerator<Song[]>): Promise<void> {
    try {
      for await (const batch of pending) {
        if (this.destroyed) return;
        const room = config.maxQueue - this.queue.length - (this.current ? 1 : 0);
        if (room <= 0) return;
        pushRequested(this.queue, splitDuplicates(batch, this.current, this.queue).fresh.slice(0, room));
        socialQueueChanged(this);
        if (!this.current && !this.playing) await this.playNext();
        else void this.refreshPanel();
      }
    } catch (error) {
      console.warn("[import] la importación en segundo plano se detuvo:", error instanceof Error ? error.message : error);
    }
  }

  /** Como `playQuery`, pero con canciones ya resueltas (playlists guardadas, favoritos…). */
  async playSongs(songs: Song[], options: { adoptPanel?: boolean; next?: boolean } = {}): Promise<PlayResult> {
    const willStart = !this.current && !this.playing;
    if (options.adoptPanel && willStart) this.expectAdoption();
    try {
      return await this.enqueue(songs, undefined, { next: options.next, dedupe: true });
    } catch (error) {
      this.cancelAdoption();
      throw error;
    }
  }

  /** Convierte el mensaje dado en el panel de reproducción y lo mantiene actualizado. */
  async adoptPanel(message: Message): Promise<void> {
    this.cancelAdoption();
    if (this.destroyed) return;
    const previous = this.panel;
    this.panel = message;
    if (previous && previous.id !== message.id) {
      await previous.delete().catch(() => undefined);
    }
    await this.refreshPanel();
  }

  /** Cancela una adopción pendiente y publica el panel de forma normal. */
  async publishPanel(): Promise<void> {
    this.cancelAdoption();
    await this.refreshPanel();
  }

  async enqueue(songs: Song[], playlistTitle?: string, options: EnqueueOptions = {}): Promise<PlayResult> {
    if (!songs.length) {
      throw new Error("No encontré canciones para poner.");
    }
    // Bemol 3.0: límites del modo fiesta y cola bloqueada durante un quiz.
    songs = socialFilterEnqueue(this.socialContext(), songs);

    let incoming = songs;
    let duplicates = 0;
    let moved: Song[] = [];
    if (options.dedupe) {
      const split = splitDuplicates(songs, this.current, this.queue);
      duplicates = split.duplicates.length;
      // Con "reproducir siguiente", lo que ya estaba en cola se sube al principio en vez de duplicarse.
      if (options.next) moved = this.bringToFront(split.duplicates);
      incoming = split.fresh;
      if (!incoming.length) {
        if (moved.length) {
          void this.refreshPanel();
          return { started: false, songs: moved, playlistTitle, duplicates, moved: moved.length };
        }
        throw new Error(this.duplicateMessage(songs));
      }
    }

    const room = config.maxQueue - this.queue.length - (this.current ? 1 : 0);
    if (room <= 0) {
      throw new Error(`La cola está llena (${config.maxQueue} canciones).`);
    }

    const accepted = incoming.slice(0, room);
    const alreadyActive = Boolean(this.current) || this.playing;
    if (options.next) this.queue.splice(moved.length, 0, ...accepted);
    else pushRequested(this.queue, accepted);
    this.clearIdle();
    socialAfterEnqueue(this.socialContext());
    const extra = { duplicates: duplicates || undefined, moved: moved.length || undefined };
    // Con `next`, las subidas van delante en el resultado, igual que en la cola.
    const placed = [...moved, ...accepted];

    // La emisora de fondo del modo 24/7 no tiene fin: si alguien pide música, le cede el paso.
    if (alreadyActive && this.playingFallbackRadio) {
      this.skipRequested = true;
      this.player.stop(true);
      return { started: true, songs: placed, playlistTitle, ...extra };
    }

    if (!alreadyActive) {
      await this.playNext();
    } else {
      await this.refreshPanel();
    }

    return { started: !alreadyActive, songs: placed, playlistTitle, ...extra };
  }

  /** Sube al principio de la cola, en su orden, las canciones dadas que ya estaban en ella. */
  private bringToFront(songs: Song[]): Song[] {
    const found: Song[] = [];
    for (const song of songs) {
      const hit = findDuplicate(song, null, this.queue);
      if (!hit || found.includes(this.queue[hit.position - 1]!)) continue;
      found.push(this.queue.splice(hit.position - 1, 1)[0]!);
    }
    this.queue.unshift(...found);
    return found;
  }

  private duplicateMessage(songs: Song[]): string {
    if (songs.length > 1) return "Todas esas canciones ya están sonando o en la cola.";
    const song = songs[0]!;
    const hit = findDuplicate(song, this.current, this.queue);
    if (hit && !hit.inQueue) return `**${song.title}** ya está sonando.`;
    return `**${song.title}** ya está en la cola (posición ${hit?.position ?? "?"}).`;
  }

  /**
   * Pide saltar la canción. Si el servidor tiene votación activada y hay
   * suficiente gente escuchando, quien no sea DJ solo suma un voto; se salta
   * al alcanzar el porcentaje configurado.
   */
  async requestSkip(member: GuildMember): Promise<string> {
    if (!this.current && this.queue.length === 0) return "No hay nada que saltar.";
    const settings = getGuildSettings(this.guildId);
    const people = listeners(this.voiceChannel);
    const voteNeeded = settings.voteskip && people.length >= settings.voteskipMinListeners && !isDj(member);
    if (!voteNeeded) return this.skip();

    if (this.skipVotes.has(member.id)) {
      return `Ya votaste. Van ${this.voteCount(people)} de ${this.votesRequired(people.length, settings.voteskipPercent)} votos para saltar.`;
    }
    this.skipVotes.add(member.id);
    const votes = this.voteCount(people);
    const required = this.votesRequired(people.length, settings.voteskipPercent);
    if (votes >= required) {
      const result = await this.skip();
      return `${result} (${votes}/${required} votos)`;
    }
    return `Voto para saltar registrado: **${votes}/${required}**. Faltan ${required - votes}.`;
  }

  /** Quita de la cola lo que puso el autoplay (al desactivarlo). La canción que suena sigue hasta acabar. */
  dropAutoplay(): number {
    const kept = this.queue.filter((song) => !isAutoplaySong(song));
    const dropped = this.queue.length - kept.length;
    if (!dropped) return 0;
    this.queue.splice(0, this.queue.length, ...kept);
    void this.refreshPanel();
    return dropped;
  }

  private voteCount(people: GuildMember[]): number {
    const present = new Set(people.map((person) => person.id));
    for (const id of this.skipVotes) if (!present.has(id)) this.skipVotes.delete(id);
    return this.skipVotes.size;
  }

  private votesRequired(listenerCount: number, percent: number): number {
    return Math.max(1, Math.ceil((listenerCount * percent) / 100));
  }

  async skip(count = 1): Promise<string> {
    if (!this.current && this.queue.length === 0) return "No hay nada que saltar.";
    const skipped = this.current?.title;
    const extra = Math.min(Math.max(0, count - 1), this.queue.length);
    this.skippedOver = extra ? this.queue.splice(0, extra) : [];
    this.skipRequested = true;
    this.userSkipped = true;
    this.player.stop(true);
    if (extra) return `Salté ${extra + 1} canciones.`;
    return skipped ? `Salté **${skipped}**.` : "Siguiente.";
  }

  async previous(): Promise<string> {
    const last = this.history.pop();
    if (!last) return "No hay canción anterior.";
    // Con "repetir cola" la anterior ya volvió al final de la cola: la movemos, no la duplicamos.
    const requeued = this.queue.indexOf(last);
    if (requeued >= 0) this.queue.splice(requeued, 1);
    if (this.current) this.queue.unshift(this.current);
    this.queue.unshift(last);
    this.current = null;
    this.skipRequested = true;
    this.player.stop(true);
    return `Vuelvo a **${last.title}**.`;
  }

  stop(): string {
    if (this.autoplayPending) {
      this.stopRequested = true;
      return "Paré la música y vacié la cola.";
    }
    if (!this.current && this.queue.length === 0) return "No hay música sonando.";
    const heard = this.playbackPositionMs;
    if (this.current && !this.playingFallbackRadio && heard >= FAILED_TRACK_MS) {
      this.playHistory.record(this.current, { playedMs: heard, skipped: false });
    }
    this.recordSocialCutoff();
    this.queue.length = 0;
    this.current = null;
    this.skipRequested = true;
    this.stopRequested = true;
    this.player.stop(true);
    this.stopPanelLoop();
    this.armIdle();
    void this.syncVoiceStatus();
    void this.refreshPanel();
    return "Paré la música y vacié la cola.";
  }

  pause(): string {
    if (!this.playing) return "No hay música sonando.";
    if (this.paused) return "Ya está en pausa.";
    this.player.pause(true);
    void this.syncVoiceStatus();
    void this.refreshPanel();
    return "Pausa.";
  }

  resume(): string {
    if (!this.playing) return "No hay música sonando.";
    if (!this.paused) return "Ya está sonando.";
    this.player.unpause();
    void this.syncVoiceStatus();
    void this.refreshPanel();
    return "Sigo.";
  }

  shuffle(): string {
    if (this.queue.length < 2) return "No hay suficiente cola para mezclar.";
    for (let i = this.queue.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [this.queue[i], this.queue[j]] = [this.queue[j]!, this.queue[i]!];
    }
    void this.refreshPanel();
    return `Mezclé ${this.queue.length} canciones.`;
  }

  cycleLoop(): string {
    const next: LoopMode = this.loopMode === "off" ? "track" : this.loopMode === "track" ? "queue" : "off";
    return this.setLoop(next);
  }

  setLoop(mode: LoopMode): string {
    this.loopMode = mode;
    void this.refreshPanel();
    return this.loopMode === "off"
      ? "Repetición desactivada."
      : this.loopMode === "track"
        ? "Repito esta canción."
        : "Repito la cola.";
  }

  setVolume(percent: number): string {
    const clamped = Math.min(150, Math.max(0, Math.round(percent)));
    this.volume = clamped / 100;
    if (this.player.state.status !== AudioPlayerStatus.Idle) {
      this.player.state.resource.volume?.setVolume(this.volume);
    }
    void this.refreshPanel();
    return `Volumen al ${clamped}%.`;
  }

  remove(position: number): string {
    const index = position - 1;
    const song = this.queue[index];
    if (!song) return "Esa posición no existe en la cola.";
    this.queue.splice(index, 1);
    void this.refreshPanel();
    return `Quité **${song.title}**.`;
  }

  clear(): string {
    if (!this.queue.length) return "La cola ya está vacía.";
    const count = this.queue.length;
    this.queue.length = 0;
    void this.refreshPanel();
    return `Limpié ${count} canciones de la cola.`;
  }

  /* ───────── Bemol 2.5: mover en cola, temporizador para dormir ───────── */

  /** Mueve una canción de la cola de `from` a `to` (posiciones como en /cola). */
  move(from: number, to: number): string {
    const song = moveInQueue(this.queue, from, to);
    if (!song) return "Esa posición no existe en la cola.";
    void this.refreshPanel();
    return `Moví **${song.title}** a la posición ${this.queue.indexOf(song) + 1}.`;
  }

  setSleepTimer(ms: number): string {
    const delay = this.sleepTimer.start(ms);
    return `😴 Paro la música y me salgo en **${formatDurationWords(delay)}**.`;
  }

  sleepAtEndOfTrack(): string {
    if (!this.current) return "No hay música sonando.";
    this.sleepTimer.atEndOfTrack();
    return `😴 Paro la música y me salgo al acabar **${this.current.title}**.`;
  }

  cancelSleep(): string {
    return this.sleepTimer.cancel() ? "Temporizador para dormir cancelado." : "No había ningún temporizador puesto.";
  }

  sleepStatus(): string {
    const status = this.sleepTimer.status;
    if (status.mode === "timer") return `😴 Me salgo en **${formatDurationWords(this.sleepTimer.remainingMs)}**.`;
    if (status.mode === "endOfTrack") return "😴 Me salgo al acabar la canción actual.";
    return "No hay ningún temporizador puesto.";
  }

  private async onSleep(): Promise<void> {
    if (this.destroyed) return;
    console.log(`[sleep] temporizador cumplido en ${this.guildName}: me salgo`);
    await this.destroy("manual");
  }

  onChannelEmpty(): void {
    if (this.emptyTimer) return;
    const settings = getGuildSettings(this.guildId);
    const delay = effectiveEmptyLeaveMs(settings);
    if (settings.stay247 || delay <= 0) return;
    this.emptyTimer = setTimeout(() => {
      this.emptyTimer = null;
      void this.destroy("empty");
    }, delay);
  }

  /* ───────────── Sesión persistente: sobrevive a reinicios del bot ───────────── */

  snapshot(): SessionSnapshot | null {
    const voiceChannelId = this.channelId;
    if (!voiceChannelId || this.destroyed) return null;
    return {
      guildId: this.guildId,
      voiceChannelId,
      textChannelId: this.textChannelId,
      current: this.current,
      queue: [...this.queue],
      positionMs: this.playbackPositionMs,
      volume: this.volumePercent,
      loop: this.loopMode,
      paused: this.paused,
      savedAt: Date.now(),
    };
  }

  saveSession(): void {
    const snapshot = this.snapshot();
    if (!snapshot) return;
    if (!snapshot.current && snapshot.queue.length === 0) {
      deleteSession(this.guildId);
      return;
    }
    try {
      saveSession(snapshot);
    } catch (error) {
      console.warn("[session] no pude guardar la sesión", error);
    }
  }

  /** Reanuda una sesión guardada: la canción actual vuelve a empezar y la cola se conserva. */
  async restore(snapshot: SessionSnapshot): Promise<void> {
    this.volume = Math.min(1.5, Math.max(0, snapshot.volume / 100));
    this.loopMode = snapshot.loop;
    const songs = [...(snapshot.current ? [snapshot.current] : []), ...snapshot.queue];
    if (!songs.length) return;
    await this.enqueue(songs);
    if (snapshot.paused) this.pause();
  }

  onChannelOccupied(): void {
    if (!this.emptyTimer) return;
    clearTimeout(this.emptyTimer);
    this.emptyTimer = null;
  }

  async destroy(reason: LeaveReason = "manual"): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;
    this.recordSocialCutoff();
    socialPlayerDestroyed(this.guildId);
    this.clearIdle();
    this.sleepTimer.cancel();
    this.cancelAdoption();
    this.stopPanelLoop();
    this.onChannelOccupied();
    const farewell = farewellEmbed(this.channelName, reason);
    const leavingChannelId = this.channelId;
    // Al reiniciar guardamos la sesión para reanudarla; en cualquier otra salida la olvidamos.
    if (reason === "shutdown") this.saveSession();
    else deleteSession(this.guildId);
    void setVoiceStatus(this.guild.client, leavingChannelId, "");
    this.stream?.destroy();
    this.stream = null;
    this.queue.length = 0;
    this.current = null;
    this.player.stop(true);
    if (this.connection.state.status !== VoiceConnectionStatus.Destroyed) {
      this.connection.destroy();
    }
    this.onDestroyed?.();

    const panel = this.panel;
    this.panel = null;
    if (panel) {
      await panel.edit(panelNotice(farewell)).catch(() => undefined);
    }
    // El panel fijo del canal de música vuelve a las instrucciones.
    if (requestChannelIdOf(this.guildId)) await setRequestHeaderIdle(this.guild);
  }

  private async handleDisconnect(reason?: VoiceConnectionDisconnectReason, closeCode?: number): Promise<void> {
    if (this.destroyed) return;
    if (reason === VoiceConnectionDisconnectReason.WebSocketClose && closeCode === 4014) {
      await this.destroy("disconnected");
      return;
    }
    try {
      await waitForStatus(this.connection, VoiceConnectionStatus.Connecting, 5_000);
      await waitForStatus(this.connection, VoiceConnectionStatus.Ready, 15_000);
    } catch {
      await this.destroy("disconnected");
    }
  }

  private async onTrackEnd(playedMs: number): Promise<void> {
    if (this.destroyed) return;

    const finished = this.current;
    this.stream?.destroy();
    this.stream = null;

    const wasSkip = this.skipRequested;
    this.skipRequested = false;
    const userSkipped = this.userSkipped;
    this.userSkipped = false;
    const skippedOver = this.skippedOver ?? [];
    this.skippedOver = [];
    // Wrapped (solo para quien lo activó): cuenta lo que de verdad sonó.
    if (finished) socialTrackEnded(this.socialContext(), finished, playedMs);

    // Si YouTube no entrega el audio, la canción "termina" al instante y pasaríamos
    // por toda la cola sin que suene nada. Tras varios fallos seguidos, paramos y avisamos.
    if (finished && !wasSkip && playedMs < FAILED_TRACK_MS) {
      this.consecutiveFailures += 1;
      console.warn(`[music] no sonó ${finished.title} (${this.consecutiveFailures}/${MAX_CONSECUTIVE_FAILURES} fallos seguidos)`);
      if (this.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        await this.stopAfterFailures();
        return;
      }
    } else if (playedMs >= FAILED_TRACK_MS) {
      this.consecutiveFailures = 0;
    }

    if (finished && !wasSkip && this.loopMode === "track") {
      this.queue.unshift(finished);
    } else if (finished) {
      this.history.push(finished);
      if (this.history.length > 25) this.history.shift();
      if (playedMs >= FAILED_TRACK_MS || userSkipped) {
        this.playHistory.record(finished, { playedMs, skipped: userSkipped });
      }
      // Saltar pasa a la siguiente, pero no saca la canción de la cola que se repite.
      if (this.loopMode === "queue" && (!wasSkip || userSkipped)) {
        this.queue.push(finished, ...skippedOver);
      }
    }

    if (finished && this.sleepTimer.takeEndOfTrack()) {
      await this.onSleep();
      return;
    }

    this.current = null;
    await this.playNext();
  }

  /**
   * Para la música tras varios fallos seguidos y lo explica en el canal de texto.
   * El reproductor ya está en reposo, así que no pasamos por stop(): sus banderas
   * (skipRequested/stopRequested) quedarían puestas para la siguiente canción.
   */
  private async stopAfterFailures(): Promise<void> {
    const failures = this.consecutiveFailures;
    this.consecutiveFailures = 0;
    console.warn(`[music] ${failures} canciones seguidas sin sonar: paro la música`);
    this.queue.length = 0;
    this.current = null;
    this.stopPanelLoop();
    this.armIdle();
    void this.syncVoiceStatus();
    await this.refreshPanel();
    const channel = await getMusicTextChannel(this.guild, this.textChannel).catch(() => null);
    if (!channel?.isTextBased()) return;
    await channel
      .send({
        embeds: [
          errorEmbed(
            `No pude reproducir ${failures} canciones seguidas, así que paré la música y vacié la cola. ` +
              "Probablemente YouTube está fallando. Intenta de nuevo en un rato.",
          ),
        ],
      })
      .catch(() => undefined);
  }

  private async playNext(): Promise<void> {
    while (!this.destroyed && this.queue.length) {
      const song = this.queue.shift()!;
      try {
        this.stream?.destroy();
        this.stream = createTrackStream(song, this.volume);
        this.current = song;
        this.skipVotes.clear();
        this.player.play(this.stream.resource);
        this.clearIdle();
        this.startPanelLoop();
        console.log(`[music] playing ${song.title}`);
        socialTrackStarted(this.socialContext(), song);
        void this.syncVoiceStatus();
        await this.refreshPanel({ bump: true });
        return;
      } catch (error) {
        console.error("[music] skip unplayable", song.title, error);
        this.stream?.destroy();
        this.stream = null;
      }
    }

    // Autoplay: si el servidor lo tiene activado, seguimos con canciones parecidas a las que gustaron,
    // sin repetir las recientes ni las saltadas y variando de artista.
    if (!this.destroyed && !this.stopRequested && getGuildSettings(this.guildId).autoplay) {
      this.autoplayPending = true;
      const picks = await planAutoplay({ history: this.playHistory, current: null, queue: this.queue, limit: 3, fetchMix })
        .catch(() => [])
        .finally(() => (this.autoplayPending = false));
      // Mientras buscábamos alguien pidió una canción: ya está sonando, no la pisamos.
      if (this.current || this.queue.length) return;
      if (picks.length && !this.destroyed && !this.stopRequested && getGuildSettings(this.guildId).autoplay) {
        const requester = { id: "", name: "Autoplay" };
        this.queue.push(...picks.map((pick) => ({ ...pick, requestedBy: requester })));
        console.log(`[autoplay] +${picks.length}: ${picks.map((pick) => pick.title).join(" | ")}`);
        await this.playNext();
        return;
      }
    }
    if (!this.destroyed && !this.stopRequested && (await this.playFallbackRadio())) return;
    this.stopRequested = false;

    this.current = null;
    this.stopPanelLoop();
    this.armIdle();
    void this.syncVoiceStatus();
    await this.refreshPanel();
  }

  /**
   * Arranca la emisora de fondo del modo 24/7, si el servidor tiene una puesta.
   * Devuelve si empezó a sonar.
   */
  async playFallbackRadio(): Promise<boolean> {
    const settings = getGuildSettings(this.guildId);
    if (!settings.stay247 || !settings.radio247Url || this.destroyed || this.queue.length) return false;
    // Si la emisora acaba de cortarse, no insistimos: dejaríamos el bot en bucle.
    if (Date.now() - this.lastFallbackAt < FALLBACK_RETRY_MS) {
      console.warn("[radio] la emisora de fondo se cortó enseguida; la dejo estar");
      return false;
    }
    this.lastFallbackAt = Date.now();
    this.queue.push(
      streamSong(settings.radio247Url, { id: "", name: "24/7" }, settings.radio247Name ?? undefined, { via: FALLBACK_MARK }),
    );
    console.log(`[radio] 24/7: pongo ${settings.radio247Name ?? settings.radio247Url}`);
    await this.playNext();
    return true;
  }

  private armIdle(): void {
    this.clearIdle();
    const settings = getGuildSettings(this.guildId);
    const delay = effectiveIdleLeaveMs(settings);
    if (settings.stay247 || delay <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      void this.destroy("idle");
    }, delay);
  }

  private clearIdle(): void {
    if (!this.idleTimer) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private expectAdoption(): void {
    this.cancelAdoption();
    this.adoptionPending = setTimeout(() => {
      this.adoptionPending = null;
      void this.refreshPanel();
    }, ADOPTION_GRACE_MS);
    this.adoptionPending.unref();
  }

  private cancelAdoption(): void {
    if (!this.adoptionPending) return;
    clearTimeout(this.adoptionPending);
    this.adoptionPending = null;
  }

  private startPanelLoop(): void {
    this.startMonitor();
    if (this.panelTimer) return;
    this.panelTimer = setInterval(() => {
      void this.refreshPanel();
    }, PANEL_REFRESH_MS);
  }

  private stopPanelLoop(): void {
    this.stopMonitor();
    if (!this.panelTimer) return;
    clearInterval(this.panelTimer);
    this.panelTimer = null;
  }

  /**
   * Publica o actualiza el panel. Con `bump`, si el panel ya no es el último
   * mensaje del canal se vuelve a publicar abajo del todo para que no se
   * pierda entre la conversación (solo se hace al empezar una canción).
   */
  async refreshPanel(options: { bump?: boolean } = {}): Promise<void> {
    if (this.destroyed) return;
    const channel = await getMusicTextChannel(this.guild, this.textChannel);
    if (!channel?.isTextBased()) return;

    const payload = playerPanel(this);

    // El canal de música tiene un panel fijo que refleja siempre lo que suena,
    // se haya pedido la música desde donde sea.
    const requestId = requestChannelIdOf(this.guildId);
    if (requestId) void updateRequestHeader(this.guild, this);

    if (requestId && channel.id === requestId) {
      // Aquí el panel es ese mensaje fijo: no publicamos otro ni lo movemos.
      const stray = this.panel;
      this.panel = null;
      if (stray && stray.channelId !== requestId) {
        await stray.edit(panelNotice(panelMovedEmbed(channel.id))).catch(() => undefined);
      } else if (stray && stray.id !== getGuildSettings(this.guildId).requestPanelMessageId) {
        await stray.delete().catch(() => undefined);
      }
      return;
    }

    if (this.panel && this.panel.channelId !== channel.id) {
      // El panel vive en otro canal de texto (por ejemplo, la respuesta a un
      // /play hecho fuera del canal de música). Lo dejamos como aviso y
      // publicamos el panel donde toca.
      const old = this.panel;
      this.panel = null;
      await old.edit(panelNotice(panelMovedEmbed(channel.id))).catch(() => undefined);
    } else if (this.panel) {
      const buried = Boolean(options.bump && channel.lastMessageId && channel.lastMessageId !== this.panel.id);
      if (!buried) {
        try {
          const updated = await editPlayerPanel(this.panel, this);
          if (this.panel?.id === updated.id) this.panel = updated;
          return;
        } catch {
          this.panel = null;
        }
      } else {
        const old = this.panel;
        this.panel = null;
        await old.delete().catch(() => undefined);
      }
    }

    if (!this.current || this.adoptionPending) return;
    this.panel = await channel.send(payload).catch(() => null);
    if (this.panel) void this.refreshPanel();
  }
}
