import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Client } from "discord.js";
import { ensureFfmpegOnPath } from "../audio/ffmpeg.js";
import type { Song } from "../audio/musicPlayer.js";

/**
 * Estado del canal de voz (la línea bajo el nombre del canal, como hace
 * Rythm): "<nota violeta> Janice STFU - Drake".
 *
 * Discord lo expone como `PUT /channels/{id}/voice-status`. El bot necesita el
 * permiso "Establecer estado del canal de voz" (o Gestionar canales).
 */

/** Emoji original (el que se ve en el portal de desarrolladores). */
const SOURCE_EMOJI_NAME = "bemol_nota";
/**
 * Versión para el estado: Discord pinta el emoji más grande que el texto y
 * alineado arriba, así que queda por encima de las letras. Esta copia lleva el
 * dibujo algo más pequeño y desplazado hacia abajo dentro del lienzo para que
 * quede centrado con el texto.
 */
const EMOJI_NAME = "bemol_estado";
const CANVAS = 128;
const GLYPH = 92;
const OFFSET_Y = 36;
const EMOJI_FILE = path.join(process.cwd(), "assets", "bemol-nota.png");
const FALLBACK_EMOJI = "🎵";
const MAX_STATUS = 500;

let emojiPromise: Promise<string> | null = null;
const warnedChannels = new Set<string>();

/** Devuelve el emoji de música del bot como `<:nombre:id>`, creándolo como emoji de la aplicación si no existe. */
export function musicEmoji(client: Client): Promise<string> {
  if (!emojiPromise) {
    emojiPromise = ensureApplicationEmoji(client).catch((error) => {
      console.warn("[voice-status] no pude preparar el emoji de la app, uso 🎵:", errorMessage(error));
      return FALLBACK_EMOJI;
    });
  }
  return emojiPromise;
}

async function ensureApplicationEmoji(client: Client): Promise<string> {
  const appId = client.application?.id;
  if (!appId) return FALLBACK_EMOJI;

  const listed = (await client.rest.get(`/applications/${appId}/emojis`)) as { items?: { id: string; name: string }[] };
  const existing = listed.items?.find((emoji) => emoji.name === EMOJI_NAME);
  if (existing) return `<:${EMOJI_NAME}:${existing.id}>`;

  // Partimos del emoji que ya tiene la app (si lo cambiaste en el portal, se respeta); si no, del PNG del repo.
  const source = listed.items?.find((emoji) => emoji.name === SOURCE_EMOJI_NAME);
  let original: Buffer = readFileSync(EMOJI_FILE);
  if (source) {
    try {
      const response = await fetch(`https://cdn.discordapp.com/emojis/${source.id}.png?size=${CANVAS}`);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      original = Buffer.from(await response.arrayBuffer());
    } catch (error) {
      console.warn("[voice-status] no pude descargar el emoji original, uso el del repo:", errorMessage(error));
    }
  }

  const png = await lowerGlyph(original);
  const image = `data:image/png;base64,${png.toString("base64")}`;
  const created = (await client.rest.post(`/applications/${appId}/emojis`, {
    body: { name: EMOJI_NAME, image },
  })) as { id: string };
  console.log(`[voice-status] emoji ${EMOJI_NAME} creado (${created.id})`);
  return `<:${EMOJI_NAME}:${created.id}>`;
}

/** Reduce el dibujo y lo baja dentro de un lienzo transparente de CANVAS×CANVAS. */
function lowerGlyph(input: Buffer): Promise<Buffer> {
  const ffmpeg = ensureFfmpegOnPath() ?? "ffmpeg";
  const x = Math.round((CANVAS - GLYPH) / 2);
  const filter = `format=rgba,scale=${GLYPH}:${GLYPH}:flags=lanczos,pad=${CANVAS}:${CANVAS}:${x}:${OFFSET_Y}:color=0x00000000`;
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpeg, ["-v", "error", "-i", "pipe:0", "-vf", filter, "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "pipe:1"]);
    const chunks: Buffer[] = [];
    let stderr = "";
    proc.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    proc.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0 && chunks.length) resolve(Buffer.concat(chunks));
      else reject(new Error(`ffmpeg salió con ${code}: ${stderr.trim()}`));
    });
    proc.stdin.end(input);
  });
}

/** Texto del estado: "Título - Artista", limpio de coletillas tipo "(Official Audio)". */
export function statusText(song: Song, paused: boolean): string {
  const prefix = paused ? "⏸" : "";
  return `${prefix} ${trackLabel(song)}`.trim().slice(0, MAX_STATUS);
}

export function trackLabel(song: Song): string {
  if (song.kind === "stream") return `📻 ${song.title}`.slice(0, 120);
  let title = song.title
    .replace(/[([【][^)\]】]*(official|oficial|audio|video|lyric|letra|visuali[sz]er|hd|hq|4k|remaster)[^)\]】]*[)\]】]/gi, "")
    .replace(/\s*\|\s*(official|oficial|audio|video|lyrics?|letra).*$/i, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  const channel = song.author.replace(/\s*-\s*topic$/i, "").replace(/vevo$/i, "").trim();

  // "Artista - Canción" → "Canción - Artista" (como Rythm). Si no hay guion, añadimos el canal.
  const split = title.match(/^(.{1,60}?)\s+[-–—]\s+(.+)$/);
  if (split) {
    const [, left, right] = split;
    return `${right!.trim()} - ${left!.trim()}`;
  }
  return channel && !title.toLowerCase().includes(channel.toLowerCase()) ? `${title} - ${channel}` : title;
}

export async function setVoiceStatus(client: Client, channelId: string | null, status: string): Promise<void> {
  if (!channelId) return;
  try {
    await client.rest.put(`/channels/${channelId}/voice-status`, { body: { status } });
  } catch (error) {
    const code = (error as { status?: number }).status;
    if (code === 403) {
      if (!warnedChannels.has(channelId)) {
        warnedChannels.add(channelId);
        console.warn(
          "[voice-status] sin permiso para cambiar el estado del canal de voz. Dale al bot el permiso «Establecer estado del canal de voz» (o Gestionar canales).",
        );
      }
      return;
    }
    console.warn("[voice-status] no pude actualizar el estado:", errorMessage(error));
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
