import fs from "node:fs/promises";
import path from "node:path";

const DATA_DIR = path.resolve(process.env.DATA_DIR || "/data");
const HISTORY_FILE = path.join(DATA_DIR, "history.json");
const MAX_ITEMS = 300;

let items = [];
let loaded = false;
let writing = Promise.resolve();

async function load() {
  if (loaded) return;
  loaded = true;
  try {
    items = JSON.parse(await fs.readFile(HISTORY_FILE, "utf8"));
    if (!Array.isArray(items)) items = [];
  } catch {
    items = [];
  }
}

/** Registra una subida (web o telegram) para mostrarla en "Ultimas subidas". */
export async function addHistory(entry) {
  await load();
  items.unshift({ at: new Date().toISOString(), ...entry });
  items = items.slice(0, MAX_ITEMS);
  writing = writing
    .then(async () => {
      await fs.mkdir(DATA_DIR, { recursive: true });
      await fs.writeFile(HISTORY_FILE, JSON.stringify(items, null, 1));
    })
    .catch((error) => console.error("No se pudo guardar el historial:", error.message));
}

export async function getHistory(limit = 50) {
  await load();
  return items.slice(0, limit);
}

/** Pequeno almacenamiento clave/valor persistente (carpeta elegida por cada chat de Telegram). */
const STATE_FILE = path.join(DATA_DIR, "state.json");
let state;

export async function getState() {
  if (!state) {
    try {
      state = JSON.parse(await fs.readFile(STATE_FILE, "utf8"));
    } catch {
      state = {};
    }
  }
  return state;
}

export async function saveState() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(STATE_FILE, JSON.stringify(state || {}, null, 1));
}
