import {
  MessageFlags,
  ChannelType,
  InteractionContextType,
  EmbedBuilder,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
} from "discord.js";
import { getVoiceSession } from "../audio/registry.js";
import { config } from "../config.js";
import { addDj, clearDjs, getDjs, getGuildSettings, removeDj, updateGuildSettings, type GuildSettings } from "../db/guildSettings.js";
import { BEMOL_COLOR } from "./embeds.js";
import { ensureRequestHeader, missingPermissions, removeRequestHeader, requestChannelIdOf } from "./requestChannel.js";

/**
 * `/config`: configuración de Bemol por servidor. Solo para quien pueda
 * gestionar el servidor (Discord lo impone con el permiso por defecto del
 * comando; además lo comprobamos nosotros).
 */
export const configCommand = new SlashCommandBuilder()
  .setName("config")
  .setDescription("Configura Bemol en este servidor")
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
  .setContexts(InteractionContextType.Guild)
  .addSubcommand((sub) => sub.setName("ver").setDescription("Muestra la configuración actual"))
  .addSubcommandGroup((group) =>
    group
      .setName("dj")
      .setDescription("DJs: quiénes pueden parar, limpiar, quitar, cambiar volumen y saltar sin votar")
      .addSubcommand((sub) =>
        sub
          .setName("añadir")
          .setDescription("Nombra DJ a un usuario")
          .addUserOption((option) => option.setName("usuario").setDescription("Quién").setRequired(true)),
      )
      .addSubcommand((sub) =>
        sub
          .setName("quitar")
          .setDescription("Quita a un usuario de la lista de DJs")
          .addUserOption((option) => option.setName("usuario").setDescription("Quién").setRequired(true)),
      )
      .addSubcommand((sub) => sub.setName("ninguno").setDescription("Sin DJs: cualquiera en el canal puede gestionar la música")),
  )
  .addSubcommand((sub) =>
    sub
      .setName("volumen")
      .setDescription("Volumen con el que arranca Bemol en este servidor")
      .addIntegerOption((option) =>
        option.setName("nivel").setDescription("0-150").setRequired(true).setMinValue(0).setMaxValue(150),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName("247")
      .setDescription("Quedarse en el canal de voz aunque no suene nada ni haya nadie")
      .addBooleanOption((option) => option.setName("activar").setDescription("Sí o no").setRequired(true)),
  )
  .addSubcommand((sub) =>
    sub
      .setName("autodc")
      .setDescription("Minutos antes de salir del canal (0 = nunca)")
      .addIntegerOption((option) =>
        option.setName("sin_musica").setDescription("Minutos sin música").setMinValue(0).setMaxValue(720),
      )
      .addIntegerOption((option) =>
        option.setName("sin_gente").setDescription("Minutos con el canal vacío").setMinValue(0).setMaxValue(720),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName("voteskip")
      .setDescription("Votación para saltar canciones cuando hay varios oyentes")
      .addBooleanOption((option) => option.setName("activar").setDescription("Sí o no").setRequired(true))
      .addIntegerOption((option) =>
        option.setName("porcentaje").setDescription("Porcentaje de oyentes necesario (por defecto 50)").setMinValue(1).setMaxValue(100),
      )
      .addIntegerOption((option) =>
        option.setName("minimo").setDescription("A partir de cuántos oyentes se vota (por defecto 3)").setMinValue(2).setMaxValue(50),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName("canal")
      .setDescription("Canal de música: cada mensaje es una canción y el panel queda fijo")
      .addChannelOption((option) =>
        option.setName("canal").setDescription("Déjalo vacío para quitar el canal de música").addChannelTypes(ChannelType.GuildText),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName("autoplay")
      .setDescription("Al acabarse la cola, seguir con canciones parecidas a la última")
      .addBooleanOption((option) => option.setName("activar").setDescription("Sí o no").setRequired(true)),
  )
  .addSubcommand((sub) => sub.setName("reiniciar").setDescription("Vuelve a los valores por defecto"));

export async function handleConfig(interaction: ChatInputCommandInteraction): Promise<void> {
  const guild = interaction.guild!;
  const sub = interaction.options.getSubcommand();
  const group = interaction.options.getSubcommandGroup(false);

  if (sub === "ver") {
    await interaction.reply({ embeds: [configEmbed(guild.id)], flags: MessageFlags.Ephemeral });
    return;
  }

  let note = "";
  if (group === "dj") {
    const user = interaction.options.getUser("usuario");
    if (sub === "añadir" && user) {
      if (user.bot) {
        await interaction.reply({ content: "Un bot no puede ser DJ.", flags: MessageFlags.Ephemeral });
        return;
      }
      note = addDj(guild.id, user.id) ? `<@${user.id}> ahora es DJ.` : `<@${user.id}> ya era DJ.`;
    } else if (sub === "quitar" && user) {
      note = removeDj(guild.id, user.id) ? `<@${user.id}> ya no es DJ.` : `<@${user.id}> no estaba en la lista de DJs.`;
    } else {
      clearDjs(guild.id);
      note = "Sin DJs: cualquiera en el canal puede gestionar la música.";
    }
    await interaction.reply({ content: `✅ ${note}`, embeds: [configEmbed(guild.id)], flags: MessageFlags.Ephemeral });
    return;
  }

  switch (sub) {
    case "volumen": {
      const level = interaction.options.getInteger("nivel", true);
      updateGuildSettings(guild.id, { defaultVolume: level });
      note = `Volumen inicial: ${level}%. Se aplica la próxima vez que entre al canal.`;
      break;
    }
    case "247": {
      const on = interaction.options.getBoolean("activar", true);
      updateGuildSettings(guild.id, { stay247: on });
      note = on ? "Modo 24/7 activado: me quedo en el canal aunque no suene nada." : "Modo 24/7 desactivado.";
      break;
    }
    case "autodc": {
      const idle = interaction.options.getInteger("sin_musica");
      const empty = interaction.options.getInteger("sin_gente");
      if (idle === null && empty === null) {
        await interaction.reply({ content: "Indica `sin_musica`, `sin_gente` o los dos.", flags: MessageFlags.Ephemeral });
        return;
      }
      updateGuildSettings(guild.id, {
        ...(idle !== null ? { idleLeaveMin: idle } : {}),
        ...(empty !== null ? { emptyLeaveMin: empty } : {}),
      });
      note = "Auto-desconexión actualizada.";
      break;
    }
    case "voteskip": {
      const on = interaction.options.getBoolean("activar", true);
      const percent = interaction.options.getInteger("porcentaje");
      const min = interaction.options.getInteger("minimo");
      updateGuildSettings(guild.id, {
        voteskip: on,
        ...(percent !== null ? { voteskipPercent: percent } : {}),
        ...(min !== null ? { voteskipMinListeners: min } : {}),
      });
      note = on ? "Votación para saltar activada." : "Votación para saltar desactivada: cualquiera salta al instante.";
      break;
    }
    case "canal": {
      await handleMusicChannel(interaction);
      return;
    }
    case "autoplay": {
      const on = interaction.options.getBoolean("activar", true);
      updateGuildSettings(guild.id, { autoplay: on });
      const dropped = on ? 0 : (getVoiceSession(guild.id)?.dropAutoplay() ?? 0);
      note = on
        ? "Autoplay activado: cuando se acabe la cola sigo con canciones parecidas."
        : `Autoplay desactivado.${dropped ? ` Quité de la cola ${dropped === 1 ? "la canción que había elegido" : `las ${dropped} canciones que había elegido`}.` : ""}`;
      break;
    }
    case "reiniciar": {
      clearDjs(guild.id);
      await removeRequestHeader(guild);
      updateGuildSettings(guild.id, {
        defaultVolume: null,
        stay247: false,
        idleLeaveMin: null,
        emptyLeaveMin: null,
        voteskip: true,
        voteskipPercent: 50,
        voteskipMinListeners: 3,
        musicChannelId: null,
        autoplay: false,
        radio247Name: null,
        radio247Url: null,
      });
      getVoiceSession(guild.id)?.dropAutoplay();
      note = "Configuración restablecida.";
      break;
    }
    default:
      await interaction.reply({ content: "Subcomando desconocido.", flags: MessageFlags.Ephemeral });
      return;
  }

  await interaction.reply({ content: `✅ ${note}`, embeds: [configEmbed(guild.id)], flags: MessageFlags.Ephemeral });
}

async function handleMusicChannel(interaction: ChatInputCommandInteraction): Promise<void> {
  const guild = interaction.guild!;
  const channel = interaction.options.getChannel("canal", false, [ChannelType.GuildText]);
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  // El panel fijo se queda en el canal anterior si no lo retiramos al cambiar.
  await removeRequestHeader(guild);
  updateGuildSettings(guild.id, { musicChannelId: channel?.id ?? null });

  const effective = requestChannelIdOf(guild.id);
  if (!effective) {
    await interaction.editReply({
      content: "✅ Sin canal de música: el panel va al chat desde el que se pide la música.",
      embeds: [configEmbed(guild.id)],
    });
    return;
  }

  await ensureRequestHeader(guild);
  await getVoiceSession(guild.id)?.refreshPanel();

  const notes: string[] = [];
  const target = channel ?? (await guild.channels.fetch(effective).catch(() => null));
  if (!channel) {
    notes.push("El `.env` define `MUSIC_CHANNEL_ID`, así que ese canal sigue siendo el de música. Quítalo del `.env` para desactivarlo del todo.");
  }
  if (target?.isTextBased() && !target.isDMBased()) {
    const missing = missingPermissions(target);
    if (missing.length) {
      notes.push(`⚠️ Me faltan permisos en ese canal: **${missing.join(", ")}**. Sin «Gestionar mensajes» no puedo borrar los pedidos.`);
    }
  }
  if (!config.messageContentIntent) {
    notes.push("⚠️ `MESSAGE_CONTENT_INTENT` está desactivado: sin ese intent no puedo leer lo que se escribe en el canal.");
  }
  notes.push("El historial que ya tenía el canal se queda; a partir de ahora lo nuevo se borra solo.");

  await interaction.editReply({
    content: [`✅ Canal de música: <#${effective}>. Escribe ahí el nombre de una canción para probarlo.`, ...notes].join("\n"),
    embeds: [configEmbed(guild.id)],
  });
}

export function configEmbed(guildId: string): EmbedBuilder {
  const settings: GuildSettings = getGuildSettings(guildId);
  const djs = getDjs(guildId);
  const minutes = (value: number | null, fallbackMs: number) => {
    const effective = value === null ? Math.round(fallbackMs / 60_000) : value;
    return effective <= 0 ? "nunca" : `${effective} min${value === null ? " (por defecto)" : ""}`;
  };
  return new EmbedBuilder()
    .setColor(BEMOL_COLOR)
    .setAuthor({ name: "⚙️  Configuración de Bemol" })
    .addFields(
      { name: "👑 DJs", value: djs.length ? djs.map((id) => `<@${id}>`).join(", ") : "Ninguno: todos pueden gestionar", inline: true },
      { name: "🔊 Volumen inicial", value: `${settings.defaultVolume ?? config.defaultVolume}%${settings.defaultVolume === null ? " (por defecto)" : ""}`, inline: true },
      { name: "💤 24/7", value: settings.stay247 ? "Activado" : "Desactivado", inline: true },
      { name: "⏱️ Salir sin música", value: settings.stay247 ? "—" : minutes(settings.idleLeaveMin, config.idleLeaveMs), inline: true },
      { name: "👥 Salir sin gente", value: settings.stay247 ? "—" : minutes(settings.emptyLeaveMin, config.emptyLeaveMs), inline: true },
      {
        name: "🗳️ Voteskip",
        value: settings.voteskip ? `${settings.voteskipPercent}% a partir de ${settings.voteskipMinListeners} oyentes` : "Desactivado",
        inline: true,
      },
      {
        name: "🎵 Canal de música",
        value: requestChannelIdOf(guildId)
          ? `<#${requestChannelIdOf(guildId)}>${settings.musicChannelId ? "" : " (del .env)"}`
          : "Ninguno: el panel va al chat desde el que se pide",
        inline: true,
      },
      { name: "🔀 Autoplay", value: settings.autoplay ? "Activado" : "Desactivado", inline: true },
      {
        name: "📻 Radio de fondo",
        value: settings.radio247Url ? `${settings.radio247Name ?? "Emisora"} (24/7)` : "Ninguna",
        inline: true,
      },
    )
    .setFooter({ text: "Cambia valores con /config dj · volumen · 247 · autodc · voteskip · autoplay · canal · reiniciar" });
}
