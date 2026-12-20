import { readFileSync } from "node:fs";
import path from "node:path";
import type { Client } from "discord.js";

/**
 * Iconos blancos de los botones del panel (Phosphor, licencia MIT en
 * assets/icons). Se suben una vez como emojis de la aplicación; mientras no
 * estén listos, o si fallan, los botones usan el emoji normal.
 */
const FALLBACK = {
  previous: "⏮️",
  pause: "⏸️",
  play: "▶️",
  next: "⏭️",
  shuffle: "🔀",
  repeat: "🔁",
  repeat_once: "🔂",
  add: "➕",
  queue: "📃",
  like: "❤️",
  stop: "⏹️",
} as const;

export type IconName = keyof typeof FALLBACK;

const PREFIX = "bemol_ui_";
const ids = new Map<IconName, string>();

export function icon(name: IconName): { id: string; name: string } | string {
  const id = ids.get(name);
  return id ? { id, name: PREFIX + name } : FALLBACK[name];
}

/** Busca los emojis de la aplicación y sube los que falten. */
export async function ensureIcons(client: Client): Promise<void> {
  const appId = client.application?.id;
  if (!appId) return;
  const route = `/applications/${appId}/emojis` as const;
  const listed = (await client.rest.get(route)) as { items?: { id: string; name: string }[] };
  const existing = new Map(listed.items?.map((emoji) => [emoji.name, emoji.id]));
  for (const name of Object.keys(FALLBACK) as IconName[]) {
    let id = existing.get(PREFIX + name);
    if (!id) {
      const file = readFileSync(path.join(process.cwd(), "assets", "icons", `${name}.png`));
      const created = (await client.rest.post(route, {
        body: { name: PREFIX + name, image: `data:image/png;base64,${file.toString("base64")}` },
      })) as { id: string };
      id = created.id;
    }
    ids.set(name, id);
  }
}
