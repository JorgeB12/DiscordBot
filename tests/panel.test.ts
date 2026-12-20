import test from "node:test";
import assert from "node:assert/strict";
import { MessageFlags, ComponentType } from "discord.js";
import type { GuildPlayer } from "../src/audio/player.js";
import { createCanvas } from "@napi-rs/canvas";

process.env.DISCORD_TOKEN = "test";
process.env.DISCORD_CLIENT_ID = "123";
const { playerPanel, panelNotice, stalePanelEmbed } = await import("../src/discord/embeds.js");
const { renderCover, editPlayerPanel } = await import("../src/discord/cover.js");
const song = { id: "abcdefghijk", url: "https://example.com", title: "Tema", author: "Artista",
  requestedBy: { name: "Jorge", id: "123" }, durationMs: 60000 };
const player = (props = {}) => ({
  current: song, loop: "off", history: [], volumePercent: 50, playbackPositionMs: 0,
  queue: [1,2,3,4].map(n => ({...song, title: `Pista ${n}`})), ...props,
} as unknown as GuildPlayer);

test("panel V2: 9 controles, tres próximas y sin menciones activas", () => {
  const payload = playerPanel(player());
  assert.equal(payload.flags, MessageFlags.IsComponentsV2);
  assert.deepEqual(payload.allowedMentions.parse, []);
  const data = payload.components[0].toJSON();
  const rows = data.components.filter(c => c.type === ComponentType.ActionRow);
  assert.deepEqual(rows.map(r => r.components.length), [5,4]);
  assert.match(JSON.stringify(data), /0:00.*Pista 3/);
  assert.doesNotMatch(JSON.stringify(data), /Pista 4/);
});

test("portada con título: se dibuja, no se repite en texto y los alfabetos sin fuente van como texto", async () => {
  const { coverText } = await import("../src/discord/embeds.js");
  const snooze = { ...song, title: "SZA - Snooze (Lyrics)", author: "7clouds" };
  assert.deepEqual(coverText(snooze), { title: "Snooze", artist: "SZA" });
  const withCover = JSON.stringify(playerPanel(player({ current: snooze }), "attachment://x.jpg"));
  assert.match(withCover, /Abrir en YouTube/);
  assert.doesNotMatch(withCover, /###/);
  assert.match(JSON.stringify(playerPanel(player({ current: snooze }))), /### \[Snooze\]/);

  const japanese = { ...song, title: "夜に駆ける", author: "YOASOBI" };
  assert.equal(coverText(japanese), null);
  assert.match(JSON.stringify(playerPanel(player({ current: japanese }), "attachment://x.jpg")), /### \[夜に駆ける/);

  const blank = createCanvas(480, 360).toBuffer("image/png");
  for (const title of ["Snooze", "No More Rain (In This Cloud)", "x".repeat(300), "palabra ".repeat(40).trim()]) {
    assert.equal((await renderCover(blank, { title, artist: "a".repeat(200) })).readUInt16BE(), 0xffd8);
  }
});

test("buscar y guardar recuperan exactamente el resultado pulsado, incluso con URLs o filas repetidas", async () => {
  const { searchControls, LIB_IDS, songToken } = await import("../src/discord/controls.js");
  const { rememberSongs, recallSong } = await import("../src/discord/library.js");
  const prefix = `https://example.com/${"a".repeat(120)}`;
  const tracks = [1, 2, 2].map(n => ({ ...song, thumbnail: null, id: `${prefix}/${n}` }));
  rememberSongs(tracks);
  const rows = searchControls(tracks);
  const ids = new Set<string>();
  for (const [i, row] of rows.entries()) {
    const action = i === 0 ? LIB_IDS.searchPlay : LIB_IDS.saveSong;
    row.components.forEach((button, j) => {
      const id = button.toJSON().custom_id!;
      ids.add(id);
      assert.ok(id.startsWith(action) && id.length <= 100);
      assert.equal(recallSong(id.slice(action.length))?.id, tracks[j]!.id);
      assert.equal(recallSong(songToken(tracks[j]!.id))?.id, tracks[j]!.id);
    });
  }
  assert.equal(ids.size, 6);
  assert.equal(recallSong(prefix.slice(0, 60)), null);
});

test("pausa, radio, reposo y panel antiguo siguen siendo V2", () => {
  for (const [payload, text] of [
    [playerPanel(player({ paused: true })), /EN PAUSA/],
    [playerPanel(player({ current: {...song, kind: "stream"} })), /RADIO EN DIRECTO/],
    [playerPanel(player({ current: null })), /Se acabó/],
    [panelNotice(stalePanelEmbed()), /ya no está activo/],
  ] as const) {
    assert.equal(payload.flags, MessageFlags.IsComponentsV2);
    assert.match(JSON.stringify(payload), text);
  }
});

test("carátula JPEG local y reutilización sin subida al actualizar", async () => {
  const jpeg = await renderCover(createCanvas(480,360).toBuffer("image/png"));
  assert.equal(jpeg.readUInt16BE(), 0xffd8);
  const message = { attachments: [{name:"bemol2-abcdefghijk.jpg", url:"https://example.com/card.jpg"}],
    edit: (p: unknown) => p };
  const result = await editPlayerPanel(message as never, player());
  assert.match(JSON.stringify(result), /card.jpg/);
  assert.ok(!("files" in result));
  assert.match(JSON.stringify(playerPanel(player(), "attachment://bemol-abcdefghijk.jpg")), /attachment:/);
});
