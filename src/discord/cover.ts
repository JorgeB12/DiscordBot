import path from "node:path";
import type { SKRSContext2D } from "@napi-rs/canvas";
import { PermissionFlagsBits, type Message } from "discord.js";
import type { GuildPlayer } from "../audio/player.js";
import { artworkUrl, type Song } from "../audio/musicPlayer.js";
import { coverText, playerPanel } from "./embeds.js";

const HEIGHT = 268;
const ART_W = 391;
const TEXT_X = 447;
const TEXT_W = 960 - TEXT_X - 32;
const TITLE_FONT = "BemolTitle";
const ARTIST_FONT = "BemolArtist";

let canvasModule: Promise<typeof import("@napi-rs/canvas")> | null = null;

/** La carga se hace una vez, con las fuentes Poppins del repo (la VM casi no trae fuentes). */
function loadCanvas() {
  canvasModule ??= import("@napi-rs/canvas").then((module) => {
    const fonts = path.join(process.cwd(), "assets", "fonts");
    module.GlobalFonts.registerFromPath(path.join(fonts, "Poppins-Bold.ttf"), TITLE_FONT);
    module.GlobalFonts.registerFromPath(path.join(fonts, "Poppins-Medium.ttf"), ARTIST_FONT);
    return module;
  });
  return canvasModule;
}

// La descarga se limita a miniaturas de YouTube; para otras fuentes se usa
// la miniatura nativa de Discord, sin descargar URLs aportadas por usuarios.
export async function renderCover(bytes: Uint8Array, text: { title: string; artist: string } | null = null) {
  const { createCanvas, loadImage } = await loadCanvas();
  const img = await loadImage(Buffer.from(bytes));
  const canvas = createCanvas(960, 268);
  const ctx = canvas.getContext("2d");
  ctx.filter = "blur(32px)";
  // hqdefault es 4:3 y trae franjas negras arriba y abajo: nos quedamos con el 16:9 central.
  const cropH = Math.min(img.height, (img.width * 9) / 16);
  const cropY = (img.height - cropH) / 2;
  ctx.drawImage(img, 0, cropY, img.width, cropH, -70, -220, 1100, 710);
  ctx.filter = "none";
  const shade = ctx.createLinearGradient(0, 0, 960, 268);
  shade.addColorStop(0, "#16093155");
  shade.addColorStop(0.62, "#271545bb");
  shade.addColorStop(1, "#100b24ef");
  ctx.fillStyle = shade;
  ctx.fillRect(0, 0, 960, 268);
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(24, 24, ART_W, 220, 22);
  ctx.clip();
  ctx.drawImage(img, 0, cropY, img.width, cropH, 24, 24, ART_W, 220);
  ctx.restore();
  if (text) {
    drawText(ctx, text);
    return canvas.encode("jpeg", 88);
  }
  ctx.fillStyle = "#ffffff";
  ctx.font = `44px ${TITLE_FONT}, sans-serif`;
  ctx.fillText("B E M O L", TEXT_X, 114);
  for (let i = 0; i < 68; i++) {
    const height = 5 + Math.abs(Math.sin(i * .72) * Math.cos(i * .16)) * 66;
    ctx.fillStyle = i % 4 === 0 ? "#f9efff" : "#c4a8ff";
    ctx.fillRect(TEXT_X + i * 7, 178 - height / 2, 3, height);
  }
  return canvas.encode("jpeg", 86);
}

/** Título en una o dos líneas, tan grande como quepa, y debajo el artista. */
function drawText(ctx: SKRSContext2D, { title, artist }: { title: string; artist: string }): void {
  const fits = (line: string) => ctx.measureText(line).width <= TEXT_W;
  let size = 68;
  let lines: string[];
  for (;;) {
    ctx.font = `${size}px ${TITLE_FONT}, sans-serif`;
    lines = wrap(title, fits);
    if ((lines.length <= 2 && lines.every(fits)) || size <= 36) break;
    size -= 4;
  }
  if (lines.length > 2) lines = [lines[0]!, lines.slice(1).join(" ")];
  lines = lines.map((line) => ellipsis(line, fits));

  const lineHeight = size * 1.12;
  let y = HEIGHT / 2 - (lines.length * lineHeight + (artist ? 46 : 0)) / 2 + size * 0.86;
  ctx.fillStyle = "#ffffff";
  for (const line of lines) {
    ctx.fillText(line, TEXT_X, y);
    y += lineHeight;
  }
  if (!artist) return;
  ctx.font = `34px ${ARTIST_FONT}, sans-serif`;
  ctx.fillStyle = "#d6c4ff";
  ctx.fillText(ellipsis(artist, fits), TEXT_X, y - lineHeight + 54);
}

function wrap(text: string, fits: (line: string) => boolean): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    const next = line ? `${line} ${word}` : word;
    if (line && !fits(next)) {
      lines.push(line);
      line = word;
    } else line = next;
  }
  return [...lines, line];
}

function ellipsis(line: string, fits: (line: string) => boolean): string {
  if (fits(line)) return line;
  let cut = line;
  while (cut && !fits(`${cut}…`)) cut = cut.slice(0, -1).trimEnd();
  return `${cut}…`;
}

async function download(url: string, song: Song) {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(3500) });
  if (!response.ok || !response.body || response.headers.get("content-type") !== "image/jpeg") return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 1_000_000) return null;
    chunks.push(chunk);
  }
  return renderCover(Buffer.concat(chunks), coverText(song));
}

const covers = new WeakMap<Song, Promise<Buffer | null>>();

export async function editPlayerPanel(message: Message, player: GuildPlayer) {
  const song = player.current;
  const url = song && artworkUrl(song);
  const id = url?.match(/^https:\/\/i\.ytimg\.com\/vi\/([\w-]{11})\/hqdefault\.jpg$/)?.[1];
  // El "2" evita reutilizar portadas del diseño anterior, que no llevan el título.
  const name = `bemol2-${id}.jpg`;
  const existing = message.attachments.find(a => a.name === name);
  const base = { embeds: [], attachments: [] };
  if (existing && id) return message.edit({ ...playerPanel(player, existing.url), embeds: [] });
  const me = message.guild?.members.me;
  if (song && url && id && me && "permissionsFor" in message.channel &&
      message.channel.permissionsFor(me)?.has(PermissionFlagsBits.AttachFiles)) {
    let pending = covers.get(song);
    if (!pending) {
      pending = download(url, song).catch(() => null);
      covers.set(song, pending);
    }
    const attachment = await pending;
    if (song !== player.current || !player.isLivePanel(message.id)) return message;
    if (attachment) {
      try {
        return await message.edit({ ...playerPanel(player, `attachment://${name}`), ...base, files: [{ attachment, name }] });
      } catch {
        covers.delete(song);
      }
    }
  }
  return message.edit({ ...playerPanel(player), ...base });
}
