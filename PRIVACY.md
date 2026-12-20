# Política de privacidad de Bemol

*Última actualización: 19 de diciembre de 2026*

Bemol es un bot de música para Discord. Esta política explica qué información trata y cómo.

## Qué información trata Bemol

Mientras está en un canal de voz, Bemol mantiene en memoria, solo durante la sesión:

- La cola de reproducción: título, enlace y duración de cada canción.
- Quién pidió cada canción: tu ID de usuario de Discord, tu nombre visible en el servidor y la URL de tu avatar, para mostrar "Pedida por" en el panel.
- El canal de voz y el canal de texto en los que está trabajando.

Esa información se borra cuando Bemol sale del canal de voz o se vacía la cola. Para poder reanudar la música tras un reinicio, la cola y el canal se guardan temporalmente y se eliminan en cuanto se reanuda o se descarta.

Bemol también mantiene **en memoria** un historial de las últimas 200 canciones que sonaron en cada servidor (título, enlace, quién la pidió, cuánto sonó y si se saltó). Sirve para `/historial`, el botón ⏮️ y para que el autoplay no repita canciones. Este historial no se guarda en disco y se pierde cuando Bemol se reinicia.

Además, Bemol guarda de forma permanente, **solo lo que tú creas a propósito**:

- **Tus playlists y favoritos**: nombre de la playlist, las canciones (título, enlace, duración, canal de YouTube), tu ID de usuario y tu nombre visible en el momento de crearla. Se guardan para que puedas usarlos en cualquier servidor y hasta que los borres con `/playlist eliminar` o `/favoritos quitar`.
- **La configuración de cada servidor**: DJs (IDs de usuario), volumen inicial, modo 24/7, tiempos de auto-desconexión, votación para saltar y canal de música, elegidos por los administradores con `/config`.

No guarda contenido de mensajes. Fuera de Wrapped (ver abajo), no guarda en disco lo que escuchas.

## Funciones sociales

Estas funciones solo guardan datos cuando tú las usas:

- **Wrapped** (`/wrapped`) está **desactivado por defecto**. Solo si lo activas con `/wrapped activar`, Bemol registra cada canción que escuchas en un canal de voz donde está él: tu ID de usuario, el servidor, la canción (título, artista, enlace y duración), cuánto la escuchaste y cuándo. Con eso calcula tu resumen. Los registros se borran solos a los **400 días**. Puedes dejar de registrar con `/wrapped desactivar` y borrarlo todo con `/wrapped borrar`.
- **Perfil musical** (`/perfil editar`): la bio, los géneros y el himno que escribas, y si tu perfil es público o privado (por defecto, público) y si muestra tus estadísticas (por defecto, no). Un perfil privado solo lo ves tú. Lo borras con `/perfil borrar`.
- **Blend** (`/blend`): la invitación guarda quién invita, a quién, el servidor y su estado. Si nadie responde, caduca a las 24 horas, y se borra 7 días después de aceptarse, rechazarse o caducar. Si la otra persona acepta, Bemol mezcla las favoritas de ambos y crea una playlist en la biblioteca de cada uno, que podéis borrar como cualquier otra.
- **Quiz** (`/quiz`): por servidor, tus partidas, victorias, puntos y aciertos, para la clasificación. Los borras con `/quiz borrar-puntos`.
- **Modo fiesta** (`/fiesta`): las reglas que eligen los DJ (canciones por persona, duración máxima, espera entre peticiones y % para saltar) se guardan por servidor. Los turnos y los votos solo existen en memoria mientras dura la fiesta.

Con `/misdatos exportar` descargas en un archivo todo lo social que Bemol guarda de ti, y con `/misdatos borrar` lo eliminas todo de una vez (Wrapped, perfil, puntuaciones del quiz e invitaciones de Blend).

## Mensajes

Bemol solo lee los mensajes necesarios para funcionar:

- Los slash commands (`/play`, `/skip`, etc.) y las pulsaciones de botones y menús.
- Los mensajes que lo mencionan (`@Bemol pon ...`) o que empiezan por su palabra de activación, únicamente para interpretar la orden.

No almacena el contenido de los mensajes, no los analiza con fines distintos a ejecutar la orden y no lee mensajes privados.

## Registros técnicos

El servidor donde corre Bemol guarda registros técnicos (logs) para diagnosticar errores. Pueden incluir el título de la canción pedida y el ID del servidor. No incluyen el contenido de conversaciones. Estos registros se rotan automáticamente y no se comparten con nadie.

## Servicios de terceros

Para reproducir música, Bemol consulta **YouTube** y descarga el audio de la canción pedida. Si pegas un enlace de **Spotify** o **Deezer**, consulta esas plataformas para leer el título, el artista y la duración, y después busca la canción en YouTube. Los enlaces de **SoundCloud** y las **radios** se reproducen desde su origen, y `/radio buscar` consulta el directorio público **Radio Browser**. En todas esas consultas el servicio recibe solo la búsqueda o el enlace, **nunca datos tuyos de Discord**. Cada servicio está sujeto a sus propias condiciones y política de privacidad.

Bemol no usa servicios de analítica, publicidad ni seguimiento.

## Con quién se comparte

Con nadie. Bemol no vende, cede ni comparte información con terceros.

## Tus derechos

Puedes ver y borrar tus playlists y favoritos en cualquier momento desde el propio bot (`/playlist lista`, `/playlist eliminar`, `/favoritos ver`, `/favoritos quitar`). Tus datos sociales los descargas con `/misdatos exportar` y los borras con `/misdatos borrar`. Los administradores pueden restablecer la configuración de su servidor con `/config reiniciar`. Si quieres que se elimine todo lo asociado a tu cuenta, contacta con el responsable del bot en el servidor de soporte indicado en `/ayuda`.

## Cambios

Si esta política cambia, se actualizará la fecha de este documento y se anunciará en el servidor de soporte.
