# Bemol — bot de música para Discord

Bemol se une a tu canal de voz y reproduce canciones y playlists de YouTube. Está pensado para servidores en español: comandos en español, panel de reproducción con botones, y órdenes en lenguaje natural (`Bemol pon ...`).

## Características

- **Panel de reproducción** que se actualiza solo: carátula, barra de progreso, quién pidió la canción, cola y siguiente tema, con botones para pausar, saltar, mezclar, repetir, ver la cola y añadir canciones.
- **Estado del canal de voz** con la canción que suena, al estilo de los bots grandes, con un emoji propio.
- **Audio oficial**: al pedir una canción por nombre, prioriza los canales "Artista - Topic" y los vídeos *Official Audio*, y descarta remixes, *sped up*, covers, karaokes, directos, videoclips y loops de una hora. Si pides una variante a propósito (`pon X remix`, `pon X en vivo`), la respeta.
- **Tres formas de usarlo**: slash commands, mención (`@Bemol pon ...`) o palabra de activación en el chat (`Bemol pon ...`).
- Cola con paginación y menú para quitar canciones, playlists de YouTube, repetición de canción o cola, mezclar, volumen.
- Se sale solo cuando el canal se queda vacío o no suena nada durante un rato, y avisa del motivo.
- **Biblioteca personal**: playlists y favoritos ligados a tu cuenta, que funcionan en cualquier servidor, con tarjetas para compartir.
- **Más fuentes**: enlaces de Spotify y Deezer (canciones, álbumes y playlists), SoundCloud, URLs de audio y radios en directo con `/radio`, además de autoplay y normalización de volumen.
- **Configuración por servidor**: DJs, votación para saltar, 24/7, auto-desconexión, autoplay y volumen inicial.
- **Reanuda la música tras un reinicio** y solo guarda lo que creas a propósito. Ver [PRIVACY.md](PRIVACY.md) y [TERMS.md](TERMS.md).

## Requisitos

- Node.js **20 o superior** (22 recomendado)
- Una aplicación de bot en el [Discord Developer Portal](https://discord.com/developers/applications)
- FFmpeg y yt-dlp se instalan solos con `npm install` (`ffmpeg-static`, `youtube-dl-exec`)

## Puesta en marcha

### 1. Crear el bot en Discord

1. **New Application → Bot → Reset Token**. Copia el token.
2. En **Bot → Privileged Gateway Intents**, activa *Message Content* solo si quieres usar `Bemol pon ...` sin mención (ver [Intents](#intents-y-permisos)).
3. **OAuth2 → URL Generator**: scopes `bot` y `applications.commands`; permisos *View Channels*, *Connect*, *Speak*, *Send Messages*, *Embed Links*, *Read Message History* y *Set Voice Channel Status*. Para el canal de música, añade *Manage Messages*.
4. Abre la URL generada e invita el bot a tu servidor.
5. Copia el **Application ID** (General Information).

### 2. Configurar

```bash
cp .env.example .env
```

Rellena al menos `DISCORD_TOKEN` y `DISCORD_CLIENT_ID`. El resto es opcional:

| Variable | Para qué |
| --- | --- |
| `DISCORD_GUILD_ID` | Registra los slash commands solo en ese servidor (al instante; útil en desarrollo) |
| `WAKE_WORD` | Palabra de activación en el chat. Por defecto `Bemol` |
| `MUSIC_CHANNEL_ID` | Canal de música por defecto: cada mensaje es un pedido y el panel queda fijo. `/config canal` lo sustituye por servidor |
| `DEFAULT_VOLUME` | Volumen inicial, 0-150. Por defecto 50 |
| `YOUTUBE_COOKIES` | Ruta a un `cookies.txt` de YouTube. Si dejas `cookies.txt` en la carpeta del proyecto se usa solo |
| `MESSAGE_CONTENT_INTENT` | `false` para arrancar sin el intent privilegiado *Message Content* |
| `OPUS_BITRATE_KBPS`, `OPUS_FEC` | Ajustes del codificador de audio. Por defecto 96 kbps sin FEC |
| `AUDIO_NORMALIZE` | Normalización de volumen entre canciones. Por defecto `true` |
| `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET` | Opcionales: listas de Spotify completas. Requieren una cuenta Premium; sin ellas se usa la página pública |
| `PRIVACY_URL`, `TERMS_URL`, `SUPPORT_URL` | Enlaces que se muestran en `/ayuda` |
| `IDLE_LEAVE_MS`, `EMPTY_LEAVE_MS`, `MAX_QUEUE` | Tiempo sin música o sin gente antes de salir, y tamaño máximo de la cola |

### 3. Arrancar

```bash
npm install
npm start
```

En desarrollo, con recarga automática: `npm run dev`.

## Cómo se usa

Métete a un canal de voz y pide una canción. Bemol responde con el panel de reproducción:

```
▶ Sonando ahora                       ┌────────┐
Tití Me Preguntó                      │ carátula│
Bad Bunny - Topic                     └────────┘
██████░░░░░░ 1:12 / 4:03

Pedida por @usuario
En cola 3 canciones · 12 min
Siguiente Moscow Mule 4:05
Repetir: No · Volumen: 50% · Se actualiza cada 12 s

[⏮] [⏸ Pausa] [⏭ Saltar] [⏹ Parar]
[🔀 Mezclar] [🔁 Repetir] [📃 Cola]
[➕ Añadir] [❤️ Me gusta] [📋 Playlist]
```

- El panel aparece en el chat desde el que pediste la música y se mueve al final del canal cuando empieza una canción, para que no se pierda entre la conversación.
- **📃 Cola** abre la lista con paginación y un menú para quitar canciones sin contar posiciones.
- `/sonando` vuelve a traer el panel al canal donde lo escribas.

### Comandos

| Slash | En el chat |
| --- | --- |
| `/play`, `/add` canción o enlace | `Bemol pon ...` · `Bemol añade ...` · pegar un enlace de YouTube |
| `/buscar salsa` | `Bemol busca salsa` y elegir en el menú |
| `/skip`, `/next`, `/pausa`, `/seguir`, `/stop` | `Bemol skip` · `Bemol pausa` · `Bemol sigue` · `Bemol para` |
| `/cola`, `/sonando` | `Bemol cola` · `Bemol qué suena` |
| `/mezclar`, `/repetir`, `/volumen 80` | `Bemol mezcla` · `Bemol repite cola` · `Bemol volumen 80` |
| `/quitar 3`, `/limpiar` | `Bemol quita 3` · `Bemol limpia` |
| `/unirme`, `/salir` | `Bemol ven` · `Bemol salte` |
| `/ayuda` | `Bemol ayuda` o solo `Bemol` |

Todo lo que funciona con `Bemol ...` funciona también mencionando al bot: `@Bemol pon ...`. Y con clic derecho en cualquier mensaje → **Apps → Añadir a Bemol** pone el enlace o el texto que contenga.

### Fuentes: Spotify, Deezer, SoundCloud, radios

`/play` acepta, además de YouTube:

| Enlace | Qué hace |
| --- | --- |
| Canción, álbum o playlist de **Spotify** | Lee los metadatos y busca cada canción en YouTube. Por defecto usa la página pública, que devuelve hasta 50 canciones por lista. Con `SPOTIFY_CLIENT_ID` y `SPOTIFY_CLIENT_SECRET` importa las listas completas, pero **la Web API de Spotify exige que la cuenta dueña de la app tenga Premium**; si responde 403, Bemol vuelve solo a la página pública |
| Canción, álbum o playlist de **Deezer** | Igual, con la API pública de Deezer, sin claves |
| Pista o lista de **SoundCloud** | Se reproduce directamente |
| URL de audio o stream (mp3, aac, m3u8, Icecast…) | Se reproduce como radio en directo |

Las listas grandes se importan **en segundo plano**: empiezan a sonar las tres primeras y el resto va entrando en la cola por lotes.

**Radio**: `/radio lista` muestra emisoras seleccionadas (chill, lo-fi, jazz, soul, indie, metal…), `/radio buscar salsa` consulta el directorio comunitario [Radio Browser](https://www.radio-browser.info) por nombre o género, y `/radio poner` acepta un nombre o una URL de stream. Las radios suenan hasta que pares o pongas otra cosa.

**Radio 24/7**: `/radio 247 emisora:Groove Salad` activa el modo 24/7 y deja esa emisora de fondo. Suena sola siempre que la cola se vacía, y se aparta en cuanto alguien pide una canción. `/radio 247` sin emisora la quita. Solo pueden cambiarlo quienes gestionan el servidor.

**Autoplay**: con `/config autoplay activar:true`, al acabarse la cola Bemol sigue con canciones parecidas a la última, a partir del mix que YouTube genera para cada vídeo. Con `/stop` no se activa.

**Normalización de volumen**: todas las fuentes pasan por el filtro `loudnorm` de ffmpeg (-14 LUFS), así no hay saltos de volumen entre canciones. Se desactiva con `AUDIO_NORMALIZE=false`.

Los enlaces de Tidal y Apple Music no están soportados.

### Biblioteca personal: playlists y favoritos

Cada usuario tiene su biblioteca, ligada a su cuenta, no al servidor: funciona en cualquier servidor donde esté Bemol.

| Comando | Qué hace |
| --- | --- |
| `/playlist crear Night Drive` | Crea una playlist (hasta 50 por usuario, 250 canciones cada una) |
| `/playlist añadir Night Drive [canción]` | Añade la canción que suena, o la que indiques por nombre o enlace. Con un álbum o playlist de Spotify, Deezer o YouTube importa la lista completa e informa de cuántas encontró |
| `/playlist ver`, `/playlist lista` | Muestra una playlist con paginación, o todas las tuyas |
| `/playlist reproducir Night Drive [mezclar]` | La pone en la cola, opcionalmente en orden aleatorio |
| `/playlist quitar`, `/playlist eliminar` | Quita una canción por posición, o borra la playlist |
| `/playlist compartir Night Drive` | Publica una tarjeta pública con **▶ Reproducir**, **🔀 Mezclar** y **💾 Guardar en mis playlists** para cualquiera del servidor |
| `/like`, botón **❤️ Me gusta** | Guarda o quita de favoritas la canción que suena |
| `/favoritos ver`, `/favoritos reproducir [mezclar]`, `/favoritos quitar` | Tus favoritas (hasta 500) |

Los nombres de playlist se autocompletan al escribir.

El botón **📋 A playlist** del panel guarda sin escribir comandos. Si solo suena una canción, va directo al menú de destino. Si además hay cola, pregunta antes si guardas **🎵 Solo la que suena** o **📃 Toda la cola**, y con eso puedes meter un álbum entero de Spotify en una playlist de una vez. El destino puede ser tus favoritas, una playlist que ya tengas o una nueva. Los botones **💾** de `/buscar` y **Guardar como playlist** de la vista de cola llevan al mismo menú.

`/buscar` muestra cinco resultados con dos filas de botones: **▶ 1–5** para ponerlos y **💾 1–5** para guardarlos sin reproducir.

### Configuración por servidor (`/config`)

Cada servidor guarda su propia configuración en una base de datos SQLite (`data/bemol.db`, incluida en Node, sin nada que instalar). Solo puede cambiarla quien tenga el permiso *Gestionar servidor*.

| Subcomando | Qué hace |
| --- | --- |
| `/config ver` | Muestra la configuración actual |
| `/config dj añadir @usuario` | DJs: solo ellos (y los administradores) pueden parar, limpiar, quitar, cambiar el volumen, saltar sin votar y desconectar. `quitar` y `ninguno` para editar la lista. Sin DJs, cualquiera en el canal puede. Quien esté solo con el bot siempre puede |
| `/config voteskip` | Con varios oyentes, `/skip` abre una votación (por defecto 50 % a partir de 3 oyentes) |
| `/config 247` | Quedarse en el canal aunque no suene nada ni haya nadie |
| `/config autodc` | Minutos sin música o sin gente antes de salir (0 = nunca) |
| `/config volumen` | Volumen inicial del servidor |
| `/config canal` | Canal de música: cada mensaje es una canción y el panel queda fijo (ver abajo) |
| `/config autoplay` | Al acabarse la cola, seguir con canciones parecidas |

### Canal de música (`/config canal`)

En el canal de música **cualquier mensaje es un pedido**: escribes `Die For You — The Weeknd` o pegas un enlace, Bemol la pone, borra tu mensaje y deja una confirmación breve que desaparece sola. En el canal queda un único **panel fijo** que muestra siempre lo que suena, se haya pedido la música desde donde sea.

- `/config canal canal:#música` lo activa en ese canal. Sin canal, lo quita.
- Si no configuras ninguno, se usa `MUSIC_CHANNEL_ID` del `.env`.
- El historial que ya tenía el canal no se toca: solo se borra lo que llega después de activar el panel.

Dentro del canal también se entienden órdenes cortas: `skip`, `pausa`, `sigue`, `para`, `cola`, `mezcla`, `volumen 50`, `quita 3`, `busca salsa`. Las que coinciden con títulos solo cuentan como orden si van solas: `sigue` reanuda, pero `Sigue así` es una canción. Fuera del canal de música, Bemol sigue respondiendo a `/play`, a los botones y a `Bemol pon ...`.

Requiere el intent **Message Content** y, en ese canal, el permiso *Gestionar mensajes* para borrar los pedidos.

### Reanudación tras reinicios

Mientras suena música, Bemol guarda la cola cada pocos segundos. Si el bot se reinicia (por una actualización, por ejemplo), vuelve a entrar al canal, reanuda la canción que sonaba desde el principio y conserva la cola, siempre que quede alguien escuchando.

## Intents y permisos

- **Message Content** es un intent privilegiado. Solo hace falta para `Bemol pon ...` sin mención y para los comandos sin prefijo en `MUSIC_CHANNEL_ID`. Con `MESSAGE_CONTENT_INTENT=false` el bot funciona igual con slash commands, botones y `@Bemol ...`, y no hay que justificarlo al verificar la app.
- **Set Voice Channel Status** permite escribir la canción bajo el nombre del canal de voz. Sin él, el bot lo avisa una vez en el log y sigue funcionando.
- No usa los intents *Presence* ni *Server Members*.

## Si YouTube pide "confirmar que no eres un bot"

Ocurre sobre todo al ejecutar el bot en un servidor (IP de centro de datos). Exporta las cookies de una sesión de YouTube en formato Netscape (por ejemplo con la extensión *Get cookies.txt LOCALLY*, preferiblemente desde una cuenta secundaria) y guárdalas como `cookies.txt` en la carpeta del proyecto. El bot las detecta solo. El archivo está en `.gitignore`: nunca lo subas.

## Desplegar en un servidor Linux

En `deploy/` hay lo necesario para dejarlo corriendo 24/7 en cualquier VM Ubuntu (por ejemplo, una instancia *Always Free* de Oracle Cloud) como servicio systemd que se reinicia solo:

- `deploy/setup.sh`: instala Node, ffmpeg y dependencias, compila y registra el servicio `bemol`.
- `deploy/bemol.service`: unidad de systemd.
- `deploy/upload.ps1`: desde Windows, compila, sube el proyecto por SSH y reinicia el servicio.

```powershell
# Primera vez: sube e instala
.\deploy\upload.ps1 -VmHost <ip-de-la-vm> -Setup

# Siguientes despliegues
.\deploy\upload.ps1 -VmHost <ip-de-la-vm>
```

Logs en vivo en la VM: `journalctl -u bemol -f`.

## Verificación de Discord

Discord exige verificar las apps que superan 100 servidores. El bot cumple la parte técnica: funciona sin intents privilegiados, responde a las interacciones en menos de 3 segundos, solo guarda lo que el usuario crea a propósito y tiene [política de privacidad](PRIVACY.md) y [términos](TERMS.md). Lo demás se hace en el Developer Portal: descripción, enlaces legales, permisos mínimos, verificación en dos pasos y verificación de identidad cuando el bot llega a 75 servidores.

Ten en cuenta que reproducir audio de YouTube está fuera de sus condiciones de servicio. Para un bot personal no suele ser un problema, pero es un riesgo si crece mucho.

## Estructura del proyecto

```
src/
  index.ts              arranque, cliente de Discord, señales
  config.ts             variables de entorno
  audio/
    player.ts           cola, reproducción, panel, estado del canal de voz
    musicPlayer.ts      búsqueda y stream (yt-dlp + ffmpeg + opus)
    audioPick.ts        ranking para elegir el audio oficial
  discord/
    handlers.ts         slash commands, botones, menús, mensajes
    embeds.ts           todos los embeds
    controls.ts         botones y menús
    intent.ts           interpretación de "Bemol pon ..."
    voiceStatus.ts      estado del canal de voz y emoji de la app
deploy/                 scripts para servidor Linux
assets/                 emoji de la app
```
