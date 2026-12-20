import { spawn } from "node:child_process";
import {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType,
  createAudioPlayer,
  createAudioResource,
  type VoiceConnection,
} from "@discordjs/voice";
import { config } from "../config.js";
import { ensureFfmpegOnPath, networkFfmpegPath, ytdlpPath } from "./ffmpeg.js";
import type { Song, TrackStream } from "./musicPlayer.js";
import { directUrlArgs, pipedClipArgs, remoteClipArgs, type ClipOptions } from "./socialClipArgs.js";

/**
 * Audio del quiz: un fragmento corto de una canción, empezando en un punto
 * concreto, y un reproductor aparte que lo suena sobre la conexión de voz sin
 * tocar la cola ni el reproductor principal.
 */

const DIRECT_URL_TIMEOUT_MS = 25_000;
const FORMAT = "bestaudio[ext=webm][acodec=opus]/bestaudio/best";

type ClipSong = Pick<Song, "url" | "title">;

function resolveDirectUrl(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(ytdlpPath(), directUrlArgs(url, config.youtubeCookies || undefined), {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let out = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("yt-dlp tardó demasiado en dar la URL del audio"));
    }, DIRECT_URL_TIMEOUT_MS);
    child.stdout?.on("data", (chunk: Buffer) => (out += chunk.toString()));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const line = out.split(/\r?\n/).find((item) => /^https?:\/\//.test(item.trim()));
      if (code === 0 && line) resolve(line.trim());
      else reject(new Error(`yt-dlp no devolvió URL (código ${code})`));
    });
  });
}

function toTrackStream(stdout: NodeJS.ReadableStream, volume: number, kill: () => void): TrackStream {
  const resource = createAudioResource(stdout as never, { inputType: StreamType.Raw, inlineVolume: true });
  resource.volume?.setVolume(Math.min(1.5, Math.max(0, volume)));
  resource.encoder?.setBitrate(config.opusBitrateKbps * 1000);
  return { resource, destroy: kill };
}

/** Crea el fragmento; primero salta por red al punto exacto y, si falla, por tubería desde yt-dlp. */
export async function createQuizClip(song: ClipSong, clip: ClipOptions, volume = 0.8): Promise<TrackStream> {
  ensureFfmpegOnPath();
  const direct = await resolveDirectUrl(song.url).catch((error: unknown) => {
    console.warn(`[quiz] sin URL directa para ${song.title}:`, error instanceof Error ? error.message : error);
    return null;
  });

  if (direct) {
    const ffmpeg = spawn(networkFfmpegPath(), remoteClipArgs(direct, clip), { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    ffmpeg.stderr?.on("data", (chunk: Buffer) => console.warn("[quiz:ffmpeg]", chunk.toString().trim().slice(0, 300)));
    ffmpeg.on("error", (error) => console.warn("[quiz:ffmpeg]", error.message));
    if (!ffmpeg.stdout) throw new Error("No pude iniciar ffmpeg para el quiz.");
    return toTrackStream(ffmpeg.stdout, volume, () => {
      if (!ffmpeg.killed) ffmpeg.kill("SIGKILL");
    });
  }

  const args = [song.url, "-o", "-", "-f", FORMAT, "-q", "--no-warnings", "--no-playlist", "--no-check-certificates", "--js-runtimes", "node"];
  if (config.youtubeCookies) args.push("--cookies", config.youtubeCookies);
  const ytdlp = spawn(ytdlpPath(), args, { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  const ffmpeg = spawn(ensureFfmpegOnPath() ?? "ffmpeg", pipedClipArgs(clip), { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  if (!ytdlp.stdout || !ffmpeg.stdin || !ffmpeg.stdout) throw new Error("No pude iniciar el audio del quiz.");
  ytdlp.stdout.pipe(ffmpeg.stdin);
  // ffmpeg corta al llegar a -t y cierra su entrada: el EPIPE de yt-dlp es esperado.
  ffmpeg.stdin.on("error", () => undefined);
  ytdlp.stdout.on("error", () => undefined);
  ffmpeg.on("error", (error) => console.warn("[quiz:ffmpeg]", error.message));
  return toTrackStream(ffmpeg.stdout, volume, () => {
    if (!ytdlp.killed) ytdlp.kill("SIGKILL");
    if (!ffmpeg.killed) ffmpeg.kill("SIGKILL");
  });
}

/**
 * Suena `stream` en la conexión con un reproductor propio y espera a que
 * acabe (o a `maxMs`, o a `signal`). Quien llama debe volver a suscribir su
 * reproductor principal después (`connection.subscribe(player)`).
 */
export function playClipOnConnection(connection: VoiceConnection, stream: TrackStream, maxMs: number, signal?: AbortSignal): Promise<void> {
  const player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Stop } });
  const subscription = connection.subscribe(player);
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      player.removeAllListeners();
      player.stop(true);
      subscription?.unsubscribe();
      stream.destroy();
      resolve();
    };
    const timer = setTimeout(finish, maxMs + 5_000);
    if (signal?.aborted) return finish();
    signal?.addEventListener("abort", finish, { once: true });
    player.on("stateChange", (oldState, newState) => {
      if (oldState.status !== AudioPlayerStatus.Idle && newState.status === AudioPlayerStatus.Idle) finish();
    });
    player.on("error", (error) => {
      console.warn("[quiz] error al sonar el fragmento:", error.message);
      finish();
    });
    player.play(stream.resource);
  });
}
