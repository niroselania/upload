import { Readable } from "node:stream";
import path from "node:path";
import { saveStream, saveFromFile, sanitizeRelativePath, listFolder, makeFolder } from "./storage.js";
import { addHistory, getState, saveState } from "./history.js";

const TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
// API de Telegram. Para archivos de mas de 20 MB se usa el servidor local (telegram-bot-api) -> http://telegram-bot-api:8081
const API_BASE = (process.env.TELEGRAM_API_URL || "https://api.telegram.org").replace(/\/+$/, "");
const IS_LOCAL_API = !API_BASE.includes("api.telegram.org");
const ALLOWED = new Set(
  String(process.env.TELEGRAM_ALLOWED_USERS || "")
    .split(/[,\s]+/)
    .map((v) => v.trim())
    .filter(Boolean)
);
const DEFAULT_DIR = sanitizeRelativePath(process.env.TELEGRAM_DEFAULT_DIR ?? "Telegram");

export const telegramStatus = {
  enabled: Boolean(TOKEN),
  running: false,
  username: null,
  localApi: IS_LOCAL_API,
  maxFileMb: IS_LOCAL_API ? 2000 : 20,
  lastError: null
};

async function api(method, body = {}) {
  const response = await fetch(`${API_BASE}/bot${TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  const data = await response.json().catch(() => ({}));
  if (!data.ok) {
    const error = new Error(data.description || `Telegram HTTP ${response.status}`);
    error.code = data.error_code || response.status;
    throw error;
  }
  return data.result;
}

const reply = (chatId, text, extra = {}) =>
  api("sendMessage", { chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true, ...extra }).catch(
    (e) => console.error("Telegram sendMessage:", e.message)
  );

const edit = (chatId, messageId, text) =>
  api("editMessageText", { chat_id: chatId, message_id: messageId, text, parse_mode: "HTML" }).catch(() =>
    reply(chatId, text)
  );

const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);

function formatBytes(bytes = 0) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

function stamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}_${p(date.getHours())}${p(
    date.getMinutes()
  )}${p(date.getSeconds())}`;
}

async function chatFolder(chatId) {
  const state = await getState();
  const value = state.folders?.[chatId];
  return value === undefined ? DEFAULT_DIR : value;
}

async function setChatFolder(chatId, folder) {
  const state = await getState();
  state.folders = state.folders || {};
  state.folders[chatId] = folder;
  await saveState();
}

/** Extrae el archivo de cualquier tipo de mensaje con adjunto. */
function extractFile(msg) {
  const when = new Date((msg.date || Date.now() / 1000) * 1000);
  const ts = stamp(when);
  if (msg.document) return { ...msg.document, name: msg.document.file_name || `documento_${ts}` };
  if (msg.photo?.length) {
    const best = msg.photo[msg.photo.length - 1];
    return { ...best, name: `foto_${ts}_${best.file_unique_id.slice(-4)}.jpg` };
  }
  if (msg.video) return { ...msg.video, name: msg.video.file_name || `video_${ts}.mp4` };
  if (msg.audio)
    return {
      ...msg.audio,
      name: msg.audio.file_name || `${[msg.audio.performer, msg.audio.title].filter(Boolean).join(" - ") || `audio_${ts}`}.mp3`
    };
  if (msg.voice) return { ...msg.voice, name: `nota_de_voz_${ts}.ogg` };
  if (msg.video_note) return { ...msg.video_note, name: `video_nota_${ts}.mp4` };
  if (msg.animation) return { ...msg.animation, name: msg.animation.file_name || `animacion_${ts}.mp4` };
  if (msg.sticker) return null;
  return null;
}

/**
 * Leyenda (caption) del archivo:
 *   ">Facturas/2026"            -> guarda en esa subcarpeta (relativa a la raiz del almacenamiento)
 *   "nombre: contrato.pdf"      -> renombra el archivo
 * Se pueden combinar en lineas separadas.
 */
function parseCaption(caption = "") {
  const out = {};
  for (const line of caption.split(/\r?\n/)) {
    const t = line.trim();
    if (t.startsWith(">")) out.folder = sanitizeRelativePath(t.slice(1));
    const m = t.match(/^nombre\s*:\s*(.+)$/i);
    if (m) out.name = sanitizeRelativePath(m[1]).split("/").pop();
  }
  return out;
}

async function downloadAndSave(file, relativePath) {
  const info = await api("getFile", { file_id: file.file_id });
  // Servidor local en modo --local: devuelve una ruta absoluta del disco compartido
  if (info.file_path && path.isAbsolute(info.file_path)) {
    return saveFromFile(info.file_path, relativePath);
  }
  const url = `${API_BASE}/file/bot${TOKEN}/${info.file_path}`;
  const response = await fetch(url);
  if (!response.ok || !response.body) throw new Error(`Descarga fallida (HTTP ${response.status})`);
  return saveStream(Readable.fromWeb(response.body), relativePath);
}

async function handleFileMessage(msg) {
  const chatId = msg.chat.id;
  const file = extractFile(msg);
  if (!file) return reply(chatId, "Ese tipo de mensaje no se puede guardar. Mandame un archivo, foto, video o audio.");

  const limitBytes = telegramStatus.maxFileMb * 1024 * 1024;
  if (file.file_size && file.file_size > limitBytes) {
    return reply(
      chatId,
      `⚠️ <b>${esc(file.name)}</b> pesa ${formatBytes(file.file_size)}.\n` +
        `Telegram solo deja a los bots bajar archivos de hasta ${telegramStatus.maxFileMb} MB` +
        (IS_LOCAL_API ? "." : " con la API normal. Activá el servidor local (ver README) para subir hasta 2 GB, o usá el sitio web.")
    );
  }

  const caption = parseCaption(msg.caption);
  const folder = caption.folder ?? (await chatFolder(chatId));
  const fileName = sanitizeRelativePath(caption.name || file.name).split("/").pop() || `archivo_${stamp()}`;
  const relativePath = folder ? `${folder}/${fileName}` : fileName;

  const status = await api("sendMessage", {
    chat_id: chatId,
    reply_to_message_id: msg.message_id,
    text: `⏳ Guardando <b>${esc(fileName)}</b>${file.file_size ? ` (${formatBytes(file.file_size)})` : ""}...`,
    parse_mode: "HTML"
  }).catch(() => null);

  try {
    const saved = await downloadAndSave(file, relativePath);
    const user = msg.from?.username ? `@${msg.from.username}` : msg.from?.first_name || String(msg.from?.id);
    await addHistory({ source: "telegram", user, path: saved.path, size: saved.size });
    console.log(`[telegram] ${user} -> ${saved.path} (${saved.size} bytes)`);
    const text = `✅ Guardado en\n<code>${esc(saved.path)}</code>\n${formatBytes(saved.size)}`;
    status ? await edit(chatId, status.message_id, text) : await reply(chatId, text);
  } catch (error) {
    console.error("[telegram] Error guardando archivo:", error);
    let detail = error.message;
    if (/file is too big/i.test(detail)) detail = `Telegram no deja bajar archivos de mas de ${telegramStatus.maxFileMb} MB.`;
    const text = `❌ No se pudo guardar <b>${esc(fileName)}</b>\n${esc(detail)}`;
    status ? await edit(chatId, status.message_id, text) : await reply(chatId, text);
  }
}

async function handleCommand(msg) {
  const chatId = msg.chat.id;
  const [rawCmd, ...rest] = msg.text.trim().split(/\s+/);
  const cmd = rawCmd.split("@")[0].toLowerCase();
  const arg = rest.join(" ");

  switch (cmd) {
    case "/start":
    case "/ayuda":
    case "/help": {
      const folder = await chatFolder(chatId);
      return reply(
        chatId,
        [
          "📦 <b>Uploader</b>",
          "Mandame cualquier archivo, foto, video o audio y lo guardo en el servidor.",
          "",
          `📁 Carpeta actual: <code>${esc(folder || "/ (raiz)")}</code>`,
          "",
          "<b>Comandos</b>",
          "/carpeta <code>ruta</code> – cambia la carpeta destino (ej: <code>/carpeta Facturas/2026</code>)",
          "/carpeta – muestra la carpeta actual",
          "/raiz – guardar en la raiz del almacenamiento",
          "/carpetas – lista las carpetas disponibles",
          "/ultimos – ultimos archivos de la carpeta actual",
          "/id – muestra tu ID de usuario",
          "",
          "<b>Tip</b>: en la leyenda del archivo podés poner",
          "<code>&gt;Otra/Carpeta</code> para mandarlo a otra carpeta solo esa vez, o",
          "<code>nombre: nuevo-nombre.pdf</code> para renombrarlo.",
          `Limite por archivo: ${telegramStatus.maxFileMb} MB.`
        ].join("\n")
      );
    }
    case "/carpeta":
    case "/folder": {
      if (!arg) {
        const folder = await chatFolder(chatId);
        return reply(chatId, `📁 Carpeta actual: <code>${esc(folder || "/ (raiz)")}</code>`);
      }
      const folder = sanitizeRelativePath(arg);
      await makeFolder(folder);
      await setChatFolder(chatId, folder);
      return reply(chatId, `📁 Listo. Ahora guardo en <code>${esc(folder)}</code>`);
    }
    case "/raiz": {
      await setChatFolder(chatId, "");
      return reply(chatId, "📁 Listo. Ahora guardo en la raiz del almacenamiento.");
    }
    case "/carpetas": {
      const base = sanitizeRelativePath(arg);
      const list = await listFolder(base);
      const lines = list.folders.slice(0, 60).map((f) => `• <code>${esc(base ? `${base}/${f}` : f)}</code>`);
      return reply(
        chatId,
        `📂 Carpetas en <code>${esc(base || "/")}</code>:\n${lines.join("\n") || "(ninguna)"}` +
          (list.folders.length > 60 ? `\n… y ${list.folders.length - 60} mas` : "")
      );
    }
    case "/ultimos": {
      const folder = await chatFolder(chatId);
      const list = await listFolder(folder);
      const lines = list.files.slice(0, 15).map((f) => `• ${esc(f.name)} <i>(${formatBytes(f.size)})</i>`);
      return reply(chatId, `🕑 Ultimos en <code>${esc(folder || "/")}</code>:\n${lines.join("\n") || "(vacia)"}`);
    }
    default:
      return reply(chatId, "No conozco ese comando. Probá /ayuda");
  }
}

async function handleUpdate(update) {
  const msg = update.message || update.channel_post;
  if (!msg) return;
  const userId = String(msg.from?.id ?? msg.chat.id);

  if (msg.text && /^\/id\b/i.test(msg.text)) {
    return reply(msg.chat.id, `Tu ID de usuario es <code>${userId}</code>\nID de este chat: <code>${msg.chat.id}</code>`);
  }

  if (!ALLOWED.has(userId) && !ALLOWED.has(String(msg.chat.id))) {
    console.warn(`[telegram] Acceso denegado a ${userId} (${msg.from?.username || "sin usuario"})`);
    return reply(
      msg.chat.id,
      `⛔ No estás autorizado.\nTu ID es <code>${userId}</code>. Agregalo en la variable <code>TELEGRAM_ALLOWED_USERS</code> del contenedor.`
    );
  }

  try {
    if (msg.text?.startsWith("/")) return await handleCommand(msg);
    if (msg.text) return reply(msg.chat.id, "Mandame un archivo y lo guardo. /ayuda para ver opciones.");
    return await handleFileMessage(msg);
  } catch (error) {
    console.error("[telegram] Error:", error);
    return reply(msg.chat.id, `❌ Error: ${esc(error.message)}`);
  }
}

/** Long polling: no necesita abrir puertos ni dominio publico. */
export async function startTelegramBot() {
  if (!TOKEN) {
    console.log("Telegram: deshabilitado (falta TELEGRAM_BOT_TOKEN).");
    return;
  }
  if (!ALLOWED.size) {
    console.warn("Telegram: TELEGRAM_ALLOWED_USERS esta vacio, nadie podra subir. Mandale /id al bot para saber tu ID.");
  }

  let offset = 0;
  // Cada chat se procesa en orden (asi "/carpeta X" seguido de un archivo respeta la carpeta),
  // pero chats distintos se atienden en paralelo.
  const chains = new Map();
  const enqueue = (update) => {
    const msg = update.message || update.channel_post;
    const key = msg?.chat?.id ?? "none";
    const next = (chains.get(key) || Promise.resolve()).then(() => handleUpdate(update)).catch(() => undefined);
    chains.set(key, next);
    next.finally(() => chains.get(key) === next && chains.delete(key));
  };

  for (;;) {
    try {
      if (!telegramStatus.running) {
        const me = await api("getMe");
        telegramStatus.username = me.username;
        await api("deleteWebhook", { drop_pending_updates: false });
        await api("setMyCommands", {
          commands: [
            { command: "ayuda", description: "Como usar el bot" },
            { command: "carpeta", description: "Ver o cambiar la carpeta destino" },
            { command: "carpetas", description: "Listar carpetas" },
            { command: "raiz", description: "Guardar en la raiz" },
            { command: "ultimos", description: "Ultimos archivos" },
            { command: "id", description: "Mostrar mi ID" }
          ]
        }).catch(() => undefined);
        telegramStatus.running = true;
        telegramStatus.lastError = null;
        console.log(`Telegram: bot @${me.username} escuchando (${IS_LOCAL_API ? "servidor local, hasta 2 GB" : "API publica, hasta 20 MB"}).`);
      }
      const updates = await api("getUpdates", {
        offset,
        timeout: 50,
        allowed_updates: ["message", "channel_post"]
      });
      for (const update of updates) {
        offset = update.update_id + 1;
        enqueue(update);
      }
    } catch (error) {
      telegramStatus.running = false;
      telegramStatus.lastError = error.message;
      console.error("Telegram:", error.message);
      if (error.code === 409) console.error("Telegram: hay otro programa usando este mismo bot. Apagalo o usa otro token.");
      await new Promise((r) => setTimeout(r, error.code === 401 ? 60000 : 5000));
    }
  }
}
