import { PermissionFlagsBits, type Message } from "discord.js";
import type { GuildPlayer } from "../audio/player.js";
import { artworkUrl, type Song } from "../audio/musicPlayer.js";
import { playerPanel } from "./embeds.js";

// La descarga se limita a miniaturas de YouTube; para otras fuentes se usa
// la miniatura nativa de Discord, sin descargar URLs aportadas por usuarios.
export async function renderCover(bytes: Uint8Array) {
  const { createCanvas, loadImage } = await import("@napi-rs/canvas");
  const img = await loadImage(Buffer.from(bytes));
  const canvas = createCanvas(960, 268);
  const ctx = canvas.getContext("2d");
  ctx.filter = "blur(32px)";
  ctx.drawImage(img, -70, -220, 1100, 710);
  ctx.filter = "none";
  const shade = ctx.createLinearGradient(0, 0, 960, 268);
  shade.addColorStop(0, "#16093155");
  shade.addColorStop(0.62, "#271545bb");
  shade.addColorStop(1, "#100b24ef");
  ctx.fillStyle = shade;
  ctx.fillRect(0, 0, 960, 268);
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(30, 24, 294, 220, 22);
  ctx.clip();
  ctx.drawImage(img, 30, 24, 294, 220);
  ctx.restore();
  ctx.fillStyle = "#ffffff";
  ctx.font = "bold 44px sans-serif";
  ctx.fillText("B E M O L", 372, 114);
  for (let i = 0; i < 76; i++) {
    const height = 5 + Math.abs(Math.sin(i * .72) * Math.cos(i * .16)) * 66;
    ctx.fillStyle = i % 4 === 0 ? "#f9efff" : "#c4a8ff";
    ctx.fillRect(374 + i * 7, 178 - height / 2, 3, height);
  }
  return canvas.encode("jpeg", 86);
}

async function download(url: string) {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(3500) });
  if (!response.ok || !response.body || response.headers.get("content-type") !== "image/jpeg") return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 1_000_000) return null;
    chunks.push(chunk);
  }
  return renderCover(Buffer.concat(chunks));
}

const covers = new WeakMap<Song, Promise<Buffer | null>>();

export async function editPlayerPanel(message: Message, player: GuildPlayer) {
  const song = player.current;
  const url = song && artworkUrl(song);
  const id = url?.match(/^https:\/\/i\.ytimg\.com\/vi\/([\w-]{11})\/hqdefault\.jpg$/)?.[1];
  const name = `bemol-${id}.jpg`;
  const existing = message.attachments.find(a => a.name === name);
  const base = { embeds: [], attachments: [] };
  if (existing && id) return message.edit({ ...playerPanel(player, existing.url), embeds: [] });
  const me = message.guild?.members.me;
  if (song && url && id && me && "permissionsFor" in message.channel &&
      message.channel.permissionsFor(me)?.has(PermissionFlagsBits.AttachFiles)) {
    let pending = covers.get(song);
    if (!pending) {
      pending = download(url).catch(() => null);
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
