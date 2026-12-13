# Uploader → \\192.168.1.95\Storage1

Sitio web + bot de Telegram para subir archivos a la carpeta compartida de red `\\192.168.1.95\Storage1`.
Todo lo que se sube (por la web o por Telegram) termina en el mismo lugar.

## Qué hace

**Sitio web**
- Ingreso con usuario y contraseña (la sesión queda abierta 72 h).
- Navegador de carpetas de Storage1: elegís el destino y podés crear carpetas nuevas.
- Arrastrar archivos o carpetas completas (respeta la estructura), botones para elegir, o pegar con Ctrl+V.
- Barra de progreso por archivo y total, velocidad, cancelar individual, 2 subidas en paralelo.
- Si el archivo ya existe lo guarda como `archivo (1).ext` (configurable con `ON_CONFLICT`).
- Indicadores de estado: si Storage1 está accesible (y espacio libre) y si el bot está activo.
- Panel "Últimas subidas" con lo que llegó por la web y por Telegram.
- Los archivos se escriben directo en Storage1 (sin copia temporal en el contenedor).

**Bot de Telegram**
- Mandale cualquier documento, foto, video, audio o nota de voz y lo guarda en Storage1.
- Te responde con la ruta donde quedó guardado.
- `/carpeta Facturas/2026` → cambia la carpeta destino para ese chat (se recuerda).
- `/carpeta` muestra la actual · `/raiz` guarda en la raíz · `/carpetas` lista carpetas · `/ultimos` últimos archivos.
- Leyenda del archivo `>Fotos/Viaje` → lo manda a esa carpeta solo esa vez.
- Leyenda `nombre: contrato.pdf` → lo renombra.
- `/id` te dice tu ID. Solo los IDs en `TELEGRAM_ALLOWED_USERS` pueden subir.
- Funciona por *long polling*: no hace falta abrir puertos ni tener dominio.

## Instalación en Portainer

1. Subí estos cambios al repo (`git push`) o reemplazá los archivos.
2. En el host de Docker instalá el soporte SMB si no está: `sudo apt install cifs-utils`.
3. En Portainer → Stacks → tu stack → **Environment variables**, cargá las de `.env.example`:
   `SMB_USER`, `SMB_PASS`, `UPLOAD_USER`, `UPLOAD_PASS`, `SESSION_SECRET`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_ALLOWED_USERS`.
4. **Pull and redeploy** (con "Re-pull image / rebuild").
5. Abrí `http://IP-DEL-HOST:3021` y mandale `/id` al bot para obtener tu ID; ponelo en `TELEGRAM_ALLOWED_USERS` y redeploy.

El volumen `storage1` monta `//192.168.1.95/Storage1` por SMB 3.0 dentro del contenedor en `/UPLOAD`.

> Si cambiás usuario/clave SMB después de haber desplegado, Docker no actualiza el volumen solo:
> bajá el stack, borrá el volumen `..._storage1` en Portainer → Volumes y volvé a desplegar.
>
> Si el NAS es viejo y falla el montaje, probá `vers=2.1` o `vers=1.0` en la línea `o:` del `docker-compose.yml`.
> Si la carpeta es de acceso libre, reemplazá `username=...,password=...` por `guest`.

## Archivos grandes por Telegram

Telegram limita a los bots a **20 MB** por archivo descargado. Para llegar a **2 GB**:

1. Sacá `api_id` y `api_hash` en https://my.telegram.org → API development tools.
2. Cargá `TELEGRAM_API_ID` y `TELEGRAM_API_HASH` en las variables del stack.
3. En `docker-compose.yml` descomentá el servicio `telegram-bot-api`, el volumen `telegram-bot-api-data`
   (en las dos partes) y la variable `TELEGRAM_API_URL`.
4. Una sola vez, desconectá el bot del servidor público abriendo en el navegador:
   `https://api.telegram.org/bot<TU_TOKEN>/logOut`
5. Redeploy. El sitio va a mostrar "hasta 2000 MB" en el indicador de Telegram.

## Variables

| Variable | Para qué | Default |
|---|---|---|
| `UPLOAD_USER` / `UPLOAD_PASS` | Login del sitio | obligatorias |
| `SESSION_SECRET` | Firma de sesiones (si falta, se cierran al reiniciar) | al azar |
| `SESSION_HOURS` | Duración de la sesión | `72` |
| `UPLOAD_DIR` | Dónde está montado Storage1 en el contenedor | `/UPLOAD` |
| `STORAGE_LABEL` | Nombre que se muestra en pantalla | `\\192.168.1.95\Storage1` |
| `MAX_FILE_SIZE_MB` | Máximo por archivo en la web | `5120` |
| `ON_CONFLICT` | `rename` o `overwrite` | `rename` |
| `PUBLIC_BASE_PATH` | Si se publica bajo una subruta (ej. `/upload-ext`) | `/` |
| `TELEGRAM_BOT_TOKEN` | Token de @BotFather (vacío = bot apagado) | — |
| `TELEGRAM_ALLOWED_USERS` | IDs autorizados, separados por coma | — |
| `TELEGRAM_DEFAULT_DIR` | Carpeta por defecto del bot dentro de Storage1 | `Telegram` |
| `TELEGRAM_API_URL` | Servidor local de la API (para 2 GB) | API pública |
| `DATA_DIR` | Historial y preferencias | `/data` |

## Problemas comunes

- **Indicador rojo de almacenamiento**: el contenedor no puede escribir en Storage1. Revisá usuario/clave SMB,
  que el host llegue a `192.168.1.95` y los logs del contenedor.
- **"Conflict: terminated by other getUpdates request"** en los logs: el mismo bot está corriendo en otro lado
  (otro script o contenedor). Solo puede haber uno.
- **El bot dice "No estás autorizado"**: agregá el ID que te muestra a `TELEGRAM_ALLOWED_USERS`.
