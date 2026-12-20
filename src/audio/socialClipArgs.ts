/**
 * Argumentos de yt-dlp y ffmpeg para los fragmentos del quiz. Sin efectos:
 * se pueden comprobar en tests sin lanzar procesos.
 */

export type ClipOptions = { offsetMs: number; durationMs: number };

const PCM_OUT = ["-f", "s16le", "-ar", "48000", "-ac", "2"];

const seconds = (ms: number) => (Math.max(0, ms) / 1000).toFixed(2);

/** Fundido de entrada y salida para que el fragmento no empiece ni corte en seco. */
export function clipFadeFilter(durationMs: number): string {
  const fadeOut = Math.min(1.5, durationMs / 4000);
  const fadeIn = Math.min(0.6, durationMs / 6000);
  return `afade=t=in:st=0:d=${fadeIn.toFixed(2)},afade=t=out:st=${seconds(durationMs - fadeOut * 1000)}:d=${fadeOut.toFixed(2)}`;
}

/** yt-dlp → URL directa del audio (para que ffmpeg salte al punto exacto con peticiones por rango). */
export function directUrlArgs(url: string, cookies?: string): string[] {
  const args = ["-g", "-f", "bestaudio[ext=webm][acodec=opus]/bestaudio/best", "--no-playlist", "--no-warnings", "--no-check-certificates", "--js-runtimes", "node", url];
  if (cookies) args.splice(args.length - 1, 0, "--cookies", cookies);
  return args;
}

/** ffmpeg leyendo la URL directa: `-ss` antes de `-i` salta sin descargar el principio. */
export function remoteClipArgs(directUrl: string, clip: ClipOptions): string[] {
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-reconnect",
    "1",
    "-reconnect_streamed",
    "1",
    "-reconnect_delay_max",
    "3",
    "-ss",
    seconds(clip.offsetMs),
    "-t",
    seconds(clip.durationMs),
    "-i",
    directUrl,
    "-af",
    clipFadeFilter(clip.durationMs),
    ...PCM_OUT,
    "pipe:1",
  ];
}

/** Alternativa por tubería (yt-dlp -o - | ffmpeg): decodifica desde el principio y descarta hasta el punto. */
export function pipedClipArgs(clip: ClipOptions): string[] {
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-i",
    "pipe:0",
    "-ss",
    seconds(clip.offsetMs),
    "-t",
    seconds(clip.durationMs),
    "-af",
    clipFadeFilter(clip.durationMs),
    ...PCM_OUT,
    "pipe:1",
  ];
}
