import express from "express";
import crypto from "node:crypto";
import {
  UPLOAD_DIR,
  saveStream,
  sanitizeRelativePath,
  listFolder,
  makeFolder,
  storageStatus
} from "./lib/storage.js";
import { addHistory, getHistory } from "./lib/history.js";
import { startTelegramBot, telegramStatus } from "./lib/telegram.js";

const PORT = Number(process.env.PORT || 3000);
const MAX_FILE_SIZE_MB = Number(process.env.MAX_FILE_SIZE_MB || 5120);
const UPLOAD_USER = process.env.UPLOAD_USER || "";
const UPLOAD_PASS = process.env.UPLOAD_PASS || "";
const PUBLIC_BASE_PATH = normalizeBasePath(process.env.PUBLIC_BASE_PATH || "/");
const STORAGE_LABEL = process.env.STORAGE_LABEL || "\\\\192.168.1.95\\Storage1";
const SESSION_HOURS = Number(process.env.SESSION_HOURS || 72);
// Si no se define, se genera una al arrancar (las sesiones se cierran al reiniciar el contenedor).
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex");

if (!UPLOAD_USER || !UPLOAD_PASS) {
  console.error("Error: UPLOAD_USER y UPLOAD_PASS son obligatorios.");
  process.exit(1);
}

const app = express();
const router = express.Router();
app.set("trust proxy", true);

router.use(express.static("public", { extensions: ["html"] }));
router.use("/api", express.json({ limit: "64kb" }));

/* ---------- Autenticacion simple con token firmado ---------- */

function sign(payload) {
  return crypto.createHmac("sha256", SESSION_SECRET).update(payload).digest("base64url");
}

function createToken(user) {
  const payload = Buffer.from(JSON.stringify({ u: user, exp: Date.now() + SESSION_HOURS * 3600_000 })).toString(
    "base64url"
  );
  return `${payload}.${sign(payload)}`;
}

function verifyToken(token) {
  const [payload, signature] = String(token || "").split(".");
  if (!payload || !signature) return null;
  const expected = sign(payload);
  if (expected.length !== signature.length || !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature))) {
    return null;
  }
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString());
    return data.exp > Date.now() ? data : null;
  } catch {
    return null;
  }
}

function safeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

const failedLogins = new Map(); // ip -> { count, until }

router.post("/api/login", (req, res) => {
  const ip = req.ip;
  const entry = failedLogins.get(ip);
  if (entry?.until > Date.now()) {
    return res.status(429).json({ error: "Demasiados intentos. Esperá un minuto." });
  }
  const { user = "", pass = "" } = req.body || {};
  if (safeEqual(user, UPLOAD_USER) && safeEqual(pass, UPLOAD_PASS)) {
    failedLogins.delete(ip);
    return res.json({ token: createToken(user), user });
  }
  const count = entry?.until && entry.until <= Date.now() ? 1 : (entry?.count || 0) + 1;
  failedLogins.set(ip, { count, until: count >= 5 ? Date.now() + 60_000 : 0 });
  return res.status(401).json({ error: "Usuario o contraseña incorrectos." });
});

function requireAuth(req, res, next) {
  const header = req.get("authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  const session = verifyToken(token);
  if (!session) return res.status(401).json({ error: "Sesión vencida. Volvé a ingresar." });
  req.user = session.u;
  next();
}

/* ---------- API ---------- */

router.get("/api/config", (_req, res) => {
  res.json({ maxFileSizeMb: MAX_FILE_SIZE_MB, storageLabel: STORAGE_LABEL });
});

router.get("/api/status", requireAuth, async (_req, res) => {
  res.json({
    storage: { label: STORAGE_LABEL, mount: UPLOAD_DIR, ...(await storageStatus()) },
    telegram: telegramStatus,
    maxFileSizeMb: MAX_FILE_SIZE_MB
  });
});

router.get("/api/folders", requireAuth, async (req, res, next) => {
  try {
    res.json(await listFolder(req.query.path || ""));
  } catch (error) {
    next(error);
  }
});

router.post("/api/folders", requireAuth, async (req, res, next) => {
  try {
    const base = sanitizeRelativePath(req.body?.path || "");
    const name = sanitizeRelativePath(req.body?.name || "");
    if (!name) return res.status(400).json({ error: "Poné un nombre de carpeta." });
    res.json({ path: await makeFolder(base ? `${base}/${name}` : name) });
  } catch (error) {
    next(error);
  }
});

router.get("/api/history", requireAuth, async (_req, res) => {
  res.json(await getHistory(60));
});

/**
 * Subida de UN archivo por request, como cuerpo binario.
 *   POST /api/upload?dir=Carpeta/Destino&path=sub/carpeta/archivo.ext
 * Se guarda directo en el almacenamiento (sin copia temporal en el contenedor).
 */
router.post("/api/upload", requireAuth, async (req, res, next) => {
  try {
    const dir = sanitizeRelativePath(req.query.dir || "");
    const rel = sanitizeRelativePath(req.query.path || "");
    if (!rel) return res.status(400).json({ error: "Falta el nombre del archivo." });

    const length = Number(req.get("content-length") || 0);
    if (length > MAX_FILE_SIZE_MB * 1024 * 1024) {
      return res.status(413).json({ error: `El archivo supera el máximo de ${MAX_FILE_SIZE_MB} MB.` });
    }

    const saved = await saveStream(req, dir ? `${dir}/${rel}` : rel);
    await addHistory({ source: "web", user: req.user, path: saved.path, size: saved.size });
    console.log(`[web] ${req.user} -> ${saved.path} (${saved.size} bytes)`);
    res.status(201).json({ ok: true, ...saved });
  } catch (error) {
    if (req.destroyed || error.code === "ERR_STREAM_PREMATURE_CLOSE" || error.code === "ECONNRESET") {
      console.warn("[web] Subida cancelada por el cliente.");
      return;
    }
    next(error);
  }
});

router.use("/api", (error, _req, res, _next) => {
  console.error("API error:", error.message);
  const status = error.status || (error.code === "ENOENT" ? 404 : 500);
  const messages = {
    ENOENT: "La carpeta no existe.",
    EACCES: "Sin permiso de escritura en el almacenamiento.",
    EPERM: "Sin permiso de escritura en el almacenamiento.",
    ENOSPC: "No queda espacio en el almacenamiento.",
    EHOSTDOWN: "No se puede llegar al servidor de archivos.",
    EIO: "Error de entrada/salida con el servidor de archivos."
  };
  res.status(status).json({ error: messages[error.code] || error.message || "Error inesperado." });
});

app.use(PUBLIC_BASE_PATH, router);
if (PUBLIC_BASE_PATH !== "/") app.get("/", (_req, res) => res.redirect(PUBLIC_BASE_PATH));

const server = app.listen(PORT, async () => {
  console.log(`Uploader escuchando en http://0.0.0.0:${PORT}${PUBLIC_BASE_PATH}`);
  console.log(`Almacenamiento: ${STORAGE_LABEL} montado en ${UPLOAD_DIR}`);
  const status = await storageStatus();
  if (!status.ok) console.error(`ATENCION: no se puede escribir en ${UPLOAD_DIR} (${status.error}). Revisá el montaje SMB.`);
  startTelegramBot();
});
// Archivos grandes por redes lentas: sin timeout de request
server.requestTimeout = 0;
server.headersTimeout = 120_000;

function normalizeBasePath(value) {
  const normalized = `/${String(value || "/")
    .trim()
    .replace(/^\/+|\/+$/g, "")}`;
  return normalized === "/" ? "/" : normalized;
}
