import { SlashCommandBuilder } from "discord.js";
import { PARTY_BOUNDS } from "./socialParty.js";

/** Slash commands de Bemol 3.0 y los ids de sus componentes (prefijo `soc:`). */

export const SOCIAL_PREFIX = "soc:";

export const SOCIAL_IDS = {
  blendAccept: "soc:blend:accept:",
  blendDecline: "soc:blend:decline:",
  blendCancel: "soc:blend:cancel:",
  wrappedDeleteConfirm: "soc:wrapped:delete:yes",
  wrappedDeleteCancel: "soc:wrapped:delete:no",
  dataDeleteConfirm: "soc:data:delete:yes",
  dataDeleteCancel: "soc:data:delete:no",
  partyReact: "soc:party:react:",
  partyRefresh: "soc:party:refresh",
  quizJoin: "soc:quiz:join",
  quizJoinFavorites: "soc:quiz:joinfav",
  quizStart: "soc:quiz:start",
  quizCancel: "soc:quiz:cancel",
  /** + número de ronda + ":" + opción */
  quizAnswer: "soc:quiz:ans:",
} as const;

const partyRuleOptions = (builder: import("discord.js").SlashCommandSubcommandBuilder) =>
  builder
    .addIntegerOption((option) =>
      option
        .setName("max_por_persona")
        .setDescription("Canciones en cola por persona")
        .setMinValue(PARTY_BOUNDS.maxPerUser[0])
        .setMaxValue(PARTY_BOUNDS.maxPerUser[1]),
    )
    .addIntegerOption((option) =>
      option
        .setName("max_minutos")
        .setDescription("Duración máxima de cada canción (minutos)")
        .setMinValue(PARTY_BOUNDS.maxSongMinutes[0])
        .setMaxValue(PARTY_BOUNDS.maxSongMinutes[1]),
    )
    .addIntegerOption((option) =>
      option
        .setName("espera_segundos")
        .setDescription("Tiempo mínimo entre peticiones de una misma persona")
        .setMinValue(PARTY_BOUNDS.cooldownSeconds[0])
        .setMaxValue(PARTY_BOUNDS.cooldownSeconds[1]),
    )
    .addIntegerOption((option) =>
      option
        .setName("umbral_skip")
        .setDescription("% de oyentes que deben reaccionar 👎 para saltar")
        .setMinValue(PARTY_BOUNDS.skipReactionPercent[0])
        .setMaxValue(PARTY_BOUNDS.skipReactionPercent[1]),
    );

export const socialCommands = [
  new SlashCommandBuilder()
    .setName("blend")
    .setDescription("Mezcla tus favoritas con las de otra persona en una playlist")
    .addSubcommand((sub) =>
      sub
        .setName("invitar")
        .setDescription("Invita a alguien a hacer un Blend (tiene que aceptar)")
        .addUserOption((option) => option.setName("usuario").setDescription("Con quién").setRequired(true)),
    )
    .addSubcommand((sub) => sub.setName("pendientes").setDescription("Invitaciones de Blend que tienes sin responder")),
  new SlashCommandBuilder()
    .setName("wrapped")
    .setDescription("Tu resumen musical (solo si lo activas)")
    .addSubcommand((sub) => sub.setName("activar").setDescription("Empieza a registrar lo que escuchas para tu Wrapped"))
    .addSubcommand((sub) =>
      sub
        .setName("desactivar")
        .setDescription("Deja de registrar lo que escuchas")
        .addBooleanOption((option) => option.setName("borrar").setDescription("Borrar también lo ya guardado")),
    )
    .addSubcommand((sub) =>
      sub
        .setName("ver")
        .setDescription("Muestra tu Wrapped")
        .addStringOption((option) =>
          option
            .setName("periodo")
            .setDescription("Qué periodo")
            .addChoices(
              { name: "Últimos 7 días", value: "semana" },
              { name: "Últimos 30 días", value: "mes" },
              { name: "Este año", value: "año" },
              { name: "Todo", value: "todo" },
            ),
        )
        .addBooleanOption((option) => option.setName("publico").setDescription("Publicarlo en el canal (por defecto solo lo ves tú)")),
    )
    .addSubcommand((sub) => sub.setName("exportar").setDescription("Descarga todo lo que Bemol guardó para tu Wrapped"))
    .addSubcommand((sub) => sub.setName("borrar").setDescription("Borra tu historial de Wrapped y lo desactiva")),
  new SlashCommandBuilder()
    .setName("perfil")
    .setDescription("Perfiles musicales")
    .addSubcommand((sub) =>
      sub
        .setName("ver")
        .setDescription("Muestra tu perfil o el de otra persona")
        .addUserOption((option) => option.setName("usuario").setDescription("De quién (si lo omites, el tuyo)")),
    )
    .addSubcommand((sub) =>
      sub
        .setName("editar")
        .setDescription("Edita tu perfil musical")
        .addStringOption((option) => option.setName("bio").setDescription("Una frase sobre tu música").setMaxLength(200))
        .addStringOption((option) => option.setName("generos").setDescription("Hasta 5, separados por comas").setMaxLength(150))
        .addStringOption((option) =>
          option.setName("himno").setDescription("Tu canción insignia: nombre o enlace, o «actual» para la que suena").setMaxLength(200),
        )
        .addBooleanOption((option) => option.setName("publico").setDescription("Que otros puedan verlo y calcular compatibilidad"))
        .addBooleanOption((option) =>
          option.setName("estadisticas").setDescription("Mostrar tus artistas más escuchados (requiere Wrapped)"),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("compatibilidad")
        .setDescription("¿Cuánto se parecen vuestros gustos?")
        .addUserOption((option) => option.setName("usuario").setDescription("Con quién").setRequired(true)),
    )
    .addSubcommand((sub) => sub.setName("borrar").setDescription("Borra tu perfil musical")),
  new SlashCommandBuilder()
    .setName("fiesta")
    .setDescription("Modo fiesta: cola por turnos, votos y reacciones")
    .addSubcommand((sub) => partyRuleOptions(sub.setName("iniciar").setDescription("Empieza el modo fiesta")))
    .addSubcommand((sub) => sub.setName("terminar").setDescription("Termina el modo fiesta"))
    .addSubcommand((sub) => sub.setName("estado").setDescription("Reglas, turnos y panel de reacciones"))
    .addSubcommand((sub) => partyRuleOptions(sub.setName("reglas").setDescription("Cambia las reglas (se guardan para el servidor)")))
    .addSubcommand((sub) =>
      sub
        .setName("votar")
        .setDescription("Vota una canción de la cola")
        .addIntegerOption((option) => option.setName("posicion").setDescription("Número en la cola").setRequired(true).setMinValue(1))
        .addStringOption((option) =>
          option
            .setName("voto")
            .setDescription("A favor o en contra")
            .setRequired(true)
            .addChoices({ name: "👍 Subir", value: "up" }, { name: "👎 Bajar", value: "down" }),
        ),
    ),
  new SlashCommandBuilder()
    .setName("quiz")
    .setDescription("Adivina la canción por un fragmento")
    .addSubcommand((sub) =>
      sub
        .setName("iniciar")
        .setDescription("Empieza un quiz en tu canal de voz")
        .addStringOption((option) =>
          option
            .setName("fuente")
            .setDescription("De dónde salen las canciones")
            .addChoices(
              { name: "Favoritas de quien se una", value: "favoritos" },
              { name: "Una de mis playlists", value: "playlist" },
              { name: "La cola y el historial de la sesión", value: "cola" },
            ),
        )
        .addStringOption((option) => option.setName("playlist").setDescription("Si la fuente es una playlist").setAutocomplete(true))
        .addIntegerOption((option) => option.setName("rondas").setDescription("Número de rondas").setMinValue(1).setMaxValue(15))
        .addIntegerOption((option) => option.setName("segundos").setDescription("Duración de cada fragmento").setMinValue(5).setMaxValue(30)),
    )
    .addSubcommand((sub) => sub.setName("parar").setDescription("Para el quiz en curso"))
    .addSubcommand((sub) => sub.setName("ranking").setDescription("Clasificación del servidor"))
    .addSubcommand((sub) => sub.setName("borrar-puntos").setDescription("Borra tus puntuaciones del quiz")),
  new SlashCommandBuilder()
    .setName("misdatos")
    .setDescription("Tus datos sociales en Bemol (Wrapped, perfil, quiz, Blend)")
    .addSubcommand((sub) => sub.setName("exportar").setDescription("Descarga todo lo social que Bemol guarda de ti"))
    .addSubcommand((sub) => sub.setName("borrar").setDescription("Borra todo lo social que Bemol guarda de ti")),
];

export const SOCIAL_COMMAND_NAMES = new Set(socialCommands.map((command) => command.name));
