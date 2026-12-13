import fs from "node:fs/promises";
import { createWriteStream } from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";

export const UPLOAD_DIR = path.resolve(process.env.UPLOAD_DIR || "/UPLOAD");
const ON_CONFLICT = (process.env.ON_CONFLICT || "rename").toLowerCase(); // rename | overwrite

/** Limpia una ruta relativa: sin "..", sin barras raras, sin caracteres invalidos para Windows/SMB. */
export function sanitizeRelativePath(value) {
  return String(value || "")
    .replaceAll("\\", "/")
    .split("/")
    .map((part) => part.replace(/[<>:"|?*\u0000-\u001f]/g, "_").replace(/[. ]+$/g, "").trim())
    .filter((part) => part && part !== "." && part !== "..")
    .join("/");
}

/** Devuelve la ruta absoluta dentro de UPLOAD_DIR o lanza error si intenta salirse. */
export function resolveInside(relativePath) {
  const safe = sanitizeRelativePath(relativePath);
  const absolute = path.resolve(UPLOAD_DIR, safe);
  if (absolute !== UPLOAD_DIR && !absolute.startsWith(`${UPLOAD_DIR}${path.sep}`)) {
    throw Object.assign(new Error("Ruta invalida."), { status: 400 });
  }
  return { safe, absolute };
}

async function exists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/** Si el archivo ya existe y ON_CONFLICT=rename, agrega " (1)", " (2)", ... */
export async function uniqueDestination(absolute) {
  if (ON_CONFLICT === "overwrite" || !(await exists(absolute))) return absolute;
  const dir = path.dirname(absolute);
  const ext = path.extname(absolute);
  const base = path.basename(absolute, ext);
  for (let i = 1; i < 10000; i++) {
    const candidate = path.join(dir, `${base} (${i})${ext}`);
    if (!(await exists(candidate))) return candidate;
  }
  throw new Error("No se pudo generar un nombre libre.");
}

/**
 * Guarda un stream directamente en el destino final (sin pasar por /tmp).
 * Escribe primero en ".part" y renombra al terminar, asi nunca queda un archivo a medias con el nombre real.
 */
export async function saveStream(stream, relativePath) {
  const { absolute } = resolveInside(relativePath);
  if (!path.basename(absolute)) throw Object.assign(new Error("Nombre de archivo vacio."), { status: 400 });
  await fs.mkdir(path.dirname(absolute), { recursive: true });
  const finalPath = await uniqueDestination(absolute);
  const partPath = `${finalPath}.part`;
  try {
    await pipeline(stream, createWriteStream(partPath));
    if (ON_CONFLICT === "overwrite") await fs.rm(finalPath, { force: true });
    await fs.rename(partPath, finalPath);
  } catch (error) {
    await fs.rm(partPath, { force: true }).catch(() => undefined);
    throw error;
  }
  const stat = await fs.stat(finalPath);
  return { path: toRelative(finalPath), size: stat.size };
}

/** Copia un archivo ya existente en disco (lo usa el bot con el servidor local de Telegram). */
export async function saveFromFile(sourcePath, relativePath) {
  const { createReadStream } = await import("node:fs");
  return saveStream(createReadStream(sourcePath), relativePath);
}

export function toRelative(absolute) {
  return path.relative(UPLOAD_DIR, absolute).split(path.sep).join("/");
}

/** Lista subcarpetas (y opcionalmente archivos) de una ruta relativa. */
export async function listFolder(relativePath) {
  const { safe, absolute } = resolveInside(relativePath);
  const entries = await fs.readdir(absolute, { withFileTypes: true });
  const folders = [];
  const files = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name.endsWith(".part")) continue;
    if (entry.isDirectory()) {
      folders.push(entry.name);
    } else if (entry.isFile()) {
      try {
        const stat = await fs.stat(path.join(absolute, entry.name));
        files.push({ name: entry.name, size: stat.size, mtime: stat.mtimeMs });
      } catch {
        /* archivo que desaparecio mientras listabamos */
      }
    }
  }
  const collator = new Intl.Collator("es", { numeric: true, sensitivity: "base" });
  folders.sort(collator.compare);
  files.sort((a, b) => b.mtime - a.mtime);
  return { path: safe, folders, files: files.slice(0, 200), totalFiles: files.length };
}

export async function makeFolder(relativePath) {
  const { safe, absolute } = resolveInside(relativePath);
  if (!safe) throw Object.assign(new Error("Nombre de carpeta vacio."), { status: 400 });
  await fs.mkdir(absolute, { recursive: true });
  return safe;
}

/** Verifica que la carpeta destino exista y se pueda escribir. */
export async function storageStatus() {
  const probe = path.join(UPLOAD_DIR, `.uploader-probe-${process.pid}`);
  try {
    await fs.writeFile(probe, "ok");
    await fs.rm(probe, { force: true });
    let free;
    try {
      const s = await fs.statfs(UPLOAD_DIR);
      free = { total: s.blocks * s.bsize, free: s.bavail * s.bsize };
    } catch {
      /* statfs no disponible */
    }
    return { ok: true, ...free };
  } catch (error) {
    return { ok: false, error: error.code || error.message };
  }
}
