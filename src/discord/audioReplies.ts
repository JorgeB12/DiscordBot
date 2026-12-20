import { EmbedBuilder } from "discord.js";
import type { PlayHistory } from "../audio/history.js";
import type { PlayResult } from "../audio/player.js";
import { formatDuration } from "../util/time.js";
import { BEMOL_COLOR, MUTED_COLOR, okEmbed } from "./embeds.js";

const PAGE_SIZE = 10;

function escapeMd(text: string): string {
  return text.replace(/([\\*_`~|[\]])/g, "\\$1");
}

export function historyEmbed(history: PlayHistory, page: number): EmbedBuilder {
  if (!history.size) {
    return new EmbedBuilder().setColor(MUTED_COLOR).setDescription("Todavía no ha sonado nada en este servidor desde que arranqué.");
  }
  const view = history.page(page, PAGE_SIZE);
  const offset = (view.page - 1) * PAGE_SIZE;
  const lines = view.items.map((entry, index) => {
    const song = entry.song;
    const tags = [
      song.durationMs > 0 ? formatDuration(song.durationMs) : "directo",
      `<t:${Math.floor(entry.endedAt / 1000)}:R>`,
      entry.skipped ? "⏭ saltada" : null,
      entry.autoplay ? "🤖 autoplay" : song.requestedBy.id ? `<@${song.requestedBy.id}>` : null,
    ].filter(Boolean);
    return `\`${offset + index + 1}.\` [${escapeMd(song.title.slice(0, 80))}](${song.url}) — ${escapeMd(song.author)}\n   ${tags.join(" · ")}`;
  });
  return new EmbedBuilder()
    .setColor(BEMOL_COLOR)
    .setAuthor({ name: "🕘  Historial" })
    .setDescription(lines.join("\n"))
    .setFooter({ text: `Página ${view.page} de ${view.pages} · ${history.size} canciones · usa /play para volver a poner una` });
}

/**
 * Respuesta de "reproducir siguiente" cuando ya sonaba algo. `songs` trae
 * primero las que ya estaban en cola y se subieron (`moved`), luego las nuevas.
 */
export function playNextEmbed(result: PlayResult): EmbedBuilder {
  const [first] = result.songs;
  const count = result.songs.length;
  const moved = result.moved ?? 0;
  const what = count > 1 ? `**${count} canciones**` : `**${escapeMd(first?.title ?? "la canción")}**`;
  const lines = [
    moved === count
      ? `⏭ ${what} ya ${count > 1 ? "estaban" : "estaba"} en la cola: ahora ${count > 1 ? "suenan" : "suena"} a continuación.`
      : `⏭ ${what} ${count > 1 ? "sonarán" : "sonará"} a continuación.`,
  ];
  if (moved && moved !== count) lines.push(`${moved} ya estaban en la cola: las subí en vez de repetirlas.`);
  const skipped = (result.duplicates ?? 0) - moved;
  if (skipped > 0) lines.push(`Omití ${skipped} que ya ${skipped > 1 ? "estaban" : "estaba"} sonando.`);
  return okEmbed(lines.join("\n"));
}
