/* ===== Estado ===== */
const $ = (s) => document.querySelector(s);
const TOKEN_KEY = "uploader.token";
const DIR_KEY = "uploader.dir";
const PARALLEL = 2;

let token = localStorage.getItem(TOKEN_KEY) || "";
let currentDir = localStorage.getItem(DIR_KEY) || "";
let maxFileSizeMb = 5120;
let queue = []; // { id, file, rel, status: pending|uploading|done|error|cancelled, loaded, xhr, el }
let uploading = false;

/* ===== Utilidades ===== */
function formatBytes(bytes = 0) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}
function timeAgo(iso) {
  const s = Math.round((Date.now() - new Date(iso)) / 1000);
  if (s < 60) return "recién";
  if (s < 3600) return `hace ${Math.round(s / 60)} min`;
  if (s < 86400) return `hace ${Math.round(s / 3600)} h`;
  return new Date(iso).toLocaleDateString("es-AR", { day: "2-digit", month: "short" });
}
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  children.flat().forEach((c) => c != null && node.append(c));
  return node;
}
let toastTimer;
function toast(message, type = "") {
  const t = $("#toast");
  t.textContent = message;
  t.className = `toast show ${type}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = "toast"), 3500);
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...(options.headers || {}) }
  });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401 && path !== "api/login") {
    logout("Tu sesión venció. Volvé a ingresar.");
    throw new Error("Sesión vencida");
  }
  if (!response.ok) throw new Error(data.error || `Error HTTP ${response.status}`);
  return data;
}

/* ===== Login ===== */
fetch("api/config")
  .then((r) => r.json())
  .then((cfg) => {
    maxFileSizeMb = cfg.maxFileSizeMb;
    $("#loginTarget").textContent = `Destino: ${cfg.storageLabel}`;
    $("#limitText").textContent = `Máximo ${formatBytes(cfg.maxFileSizeMb * 1024 * 1024)} por archivo`;
  })
  .catch(() => undefined);

$("#loginForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("#loginError").textContent = "";
  try {
    const data = await api("api/login", {
      method: "POST",
      body: JSON.stringify({ user: $("#user").value.trim(), pass: $("#pass").value })
    });
    token = data.token;
    localStorage.setItem(TOKEN_KEY, token);
    $("#pass").value = "";
    showApp();
  } catch (error) {
    $("#loginError").textContent = error.message;
  }
});

$("#logout").addEventListener("click", () => logout());

function logout(message) {
  token = "";
  localStorage.removeItem(TOKEN_KEY);
  $("#appView").hidden = true;
  $("#loginView").hidden = false;
  if (message) $("#loginError").textContent = message;
}

async function showApp() {
  $("#loginView").hidden = true;
  $("#appView").hidden = false;
  try {
    const payload = JSON.parse(atob(token.split(".")[0].replace(/-/g, "+").replace(/_/g, "/")));
    $("#whoami").textContent = payload.u;
  } catch {
    /* ignore */
  }
  await Promise.all([loadStatus(), loadFolder(currentDir).catch(() => loadFolder("")), loadHistory()]);
}

/* ===== Estado del servidor ===== */
async function loadStatus() {
  try {
    const s = await api("api/status");
    const sc = $("#storageChip");
    sc.classList.toggle("ok", s.storage.ok);
    sc.classList.toggle("bad", !s.storage.ok);
    sc.querySelector("span").textContent = s.storage.ok
      ? `${s.storage.label}${s.storage.free ? ` · ${formatBytes(s.storage.free)} libres` : ""}`
      : `${s.storage.label} · sin acceso`;
    sc.title = s.storage.ok ? `Montado en ${s.storage.mount}` : `Error: ${s.storage.error}`;

    const tc = $("#telegramChip");
    const tg = s.telegram;
    tc.classList.toggle("ok", tg.running);
    tc.classList.toggle("bad", tg.enabled && !tg.running);
    tc.querySelector("span").textContent = !tg.enabled
      ? "Telegram apagado"
      : tg.running
        ? `@${tg.username}`
        : "Telegram con error";
    tc.title = tg.lastError || (tg.enabled ? `Hasta ${tg.maxFileMb} MB por archivo` : "Falta TELEGRAM_BOT_TOKEN");
    if (tg.username) tc.href = `https://t.me/${tg.username}`;
    else tc.removeAttribute("href");
    $("#tgText").textContent = tg.username
      ? `Mandale un archivo a @${tg.username} (hasta ${tg.maxFileMb} MB) y se guarda en el servidor.`
      : "El bot no está configurado. Definí TELEGRAM_BOT_TOKEN en el contenedor.";
  } catch {
    /* manejado en api() */
  }
}

/* ===== Carpetas ===== */
async function loadFolder(dir) {
  const data = await api(`api/folders?path=${encodeURIComponent(dir)}`);
  currentDir = data.path;
  localStorage.setItem(DIR_KEY, currentDir);
  renderBreadcrumb();

  const box = $("#folders");
  box.replaceChildren();
  if (currentDir) {
    const up = currentDir.split("/").slice(0, -1).join("/");
    box.append(folderButton("..", up, "up"));
  }
  data.folders.forEach((name) => box.append(folderButton(name, currentDir ? `${currentDir}/${name}` : name)));
  if (!data.folders.length && !currentDir) box.append(el("span", { className: "muted tiny", textContent: "Sin subcarpetas" }));
  if (data.totalFiles) {
    box.append(el("span", { className: "muted tiny count", textContent: `${data.totalFiles} archivo(s) en esta carpeta` }));
  }
}

function folderButton(name, target, extra = "") {
  const b = el("button", { type: "button", className: `folder ${extra}`, title: target || "/" });
  b.append(
    el("span", { className: "ficon", textContent: extra === "up" ? "↩" : "📁" }),
    el("span", { textContent: extra === "up" ? "Subir un nivel" : name })
  );
  b.addEventListener("click", () => loadFolder(target).catch((e) => toast(e.message, "bad")));
  return b;
}

function renderBreadcrumb() {
  const nav = $("#breadcrumb");
  nav.replaceChildren();
  const parts = currentDir ? currentDir.split("/") : [];
  const root = el("button", { type: "button", className: "crumb", textContent: "Storage1" });
  root.addEventListener("click", () => loadFolder(""));
  nav.append(root);
  parts.forEach((part, i) => {
    nav.append(el("span", { className: "sep", textContent: "›" }));
    const target = parts.slice(0, i + 1).join("/");
    const crumb = el("button", { type: "button", className: "crumb", textContent: part });
    crumb.addEventListener("click", () => loadFolder(target));
    nav.append(crumb);
  });
}

$("#newFolderBtn").addEventListener("click", () => {
  $("#folderParent").textContent = `Dentro de: Storage1/${currentDir}`;
  $("#folderName").value = "";
  $("#folderDialog").showModal();
});
$("#folderDialog").addEventListener("close", async () => {
  if ($("#folderDialog").returnValue !== "ok") return;
  try {
    const data = await api("api/folders", {
      method: "POST",
      body: JSON.stringify({ path: currentDir, name: $("#folderName").value })
    });
    await loadFolder(data.path);
    toast("Carpeta creada", "ok");
  } catch (error) {
    toast(error.message, "bad");
  }
});

/* ===== Selección de archivos ===== */
$("#files").addEventListener("change", (e) => {
  addFiles([...e.target.files]);
  e.target.value = "";
});
$("#folder").addEventListener("change", (e) => {
  addFiles([...e.target.files]);
  e.target.value = "";
});

const dz = $("#dropZone");
["dragenter", "dragover"].forEach((ev) =>
  dz.addEventListener(ev, (e) => {
    e.preventDefault();
    dz.classList.add("dragging");
  })
);
dz.addEventListener("dragleave", (e) => {
  if (!dz.contains(e.relatedTarget)) dz.classList.remove("dragging");
});
dz.addEventListener("drop", async (e) => {
  e.preventDefault();
  dz.classList.remove("dragging");
  const files = e.dataTransfer.items
    ? await filesFromItems([...e.dataTransfer.items])
    : [...e.dataTransfer.files];
  addFiles(files);
});
// También se puede pegar (Ctrl+V) una captura o archivo
document.addEventListener("paste", (e) => {
  if ($("#appView").hidden) return;
  const files = [...(e.clipboardData?.files || [])];
  if (files.length) addFiles(files);
});

function addFiles(files) {
  const limit = maxFileSizeMb * 1024 * 1024;
  let skipped = 0;
  for (const file of files) {
    if (file.size > limit) {
      skipped++;
      continue;
    }
    const rel = file.webkitRelativePath || file.relativePath || file.name;
    if (queue.some((q) => q.rel === rel && q.file.size === file.size && q.status === "pending")) continue;
    const item = { id: crypto.randomUUID?.() || String(Math.random()), file, rel, status: "pending", loaded: 0 };
    item.el = renderItem(item);
    queue.push(item);
    $("#queue").append(item.el);
  }
  if (skipped) toast(`${skipped} archivo(s) superan el máximo de ${formatBytes(limit)}`, "bad");
  updateSummary();
}

function renderItem(item) {
  const li = el("li", { className: "item pending" });
  const cancel = el("button", { type: "button", className: "icon-btn", title: "Quitar", textContent: "✕" });
  cancel.addEventListener("click", () => {
    if (item.status === "uploading") item.xhr?.abort();
    if (item.status === "pending" || item.status === "uploading") item.status = "cancelled";
    if (!uploading || item.status !== "uploading") {
      queue = queue.filter((q) => q !== item);
      li.remove();
    }
    updateSummary();
  });
  li.append(
    el(
      "div",
      { className: "item-row" },
      el("span", { className: "name", textContent: item.rel, title: item.rel }),
      el("span", { className: "meta", textContent: formatBytes(item.file.size) }),
      cancel
    ),
    el("div", { className: "bar" }, el("span")),
    el("div", { className: "msg muted tiny" })
  );
  return li;
}

function setItem(item, status, message = "") {
  item.status = status;
  item.el.className = `item ${status}`;
  item.el.querySelector(".msg").textContent = message;
  const pct = status === "done" ? 100 : item.file.size ? (item.loaded / item.file.size) * 100 : 0;
  item.el.querySelector(".bar span").style.width = `${pct}%`;
}

function updateSummary() {
  const pending = queue.filter((q) => q.status === "pending");
  const total = queue.reduce((s, q) => s + q.file.size, 0);
  $("#queueHead").hidden = queue.length === 0;
  $("#queueTitle").textContent = `${queue.length} archivo(s)`;
  $("#queueInfo").textContent = ` · ${formatBytes(total)} · destino: Storage1/${currentDir}`;
  $("#uploadBtn").disabled = uploading || pending.length === 0;
  $("#uploadBtn").textContent = uploading ? "Subiendo…" : pending.length ? `Subir ${pending.length}` : "Subir";
  $("#clearBtn").disabled = uploading;
}

$("#clearBtn").addEventListener("click", () => {
  queue = [];
  $("#queue").replaceChildren();
  $("#totalBar").hidden = true;
  updateSummary();
});

/* ===== Subida ===== */
$("#uploadBtn").addEventListener("click", startUpload);

async function startUpload() {
  const items = queue.filter((q) => q.status === "pending");
  if (!items.length) return;
  uploading = true;
  const dir = currentDir;
  const totalBytes = items.reduce((s, q) => s + q.file.size, 0) || 1;
  const bar = $("#totalBar");
  bar.hidden = false;
  const refreshTotal = () => {
    const done = items.reduce((s, q) => s + (q.status === "done" ? q.file.size : q.loaded), 0);
    bar.querySelector("span").style.width = `${(done / totalBytes) * 100}%`;
  };
  updateSummary();

  let index = 0;
  const worker = async () => {
    while (index < items.length) {
      const item = items[index++];
      if (item.status !== "pending") continue;
      await uploadOne(item, dir, refreshTotal);
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));

  uploading = false;
  updateSummary();
  const ok = items.filter((q) => q.status === "done").length;
  const bad = items.filter((q) => q.status === "error").length;
  toast(bad ? `${ok} subidos, ${bad} con error` : `Listo: ${ok} archivo(s) subidos`, bad ? "bad" : "ok");
  loadHistory();
  loadFolder(currentDir).catch(() => undefined);
  loadStatus();
}

function uploadOne(item, dir, onProgress) {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    item.xhr = xhr;
    const started = Date.now();
    setItem(item, "uploading", "Subiendo…");
    xhr.open("POST", `api/upload?dir=${encodeURIComponent(dir)}&path=${encodeURIComponent(item.rel)}`);
    xhr.setRequestHeader("authorization", `Bearer ${token}`);
    xhr.setRequestHeader("content-type", "application/octet-stream");
    xhr.upload.onprogress = (e) => {
      item.loaded = e.loaded;
      const secs = (Date.now() - started) / 1000;
      const speed = secs > 0.5 ? ` · ${formatBytes(e.loaded / secs)}/s` : "";
      setItem(item, "uploading", `${Math.round((e.loaded / (e.total || 1)) * 100)}%${speed}`);
      onProgress();
    };
    xhr.onload = () => {
      let data = {};
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        /* ignore */
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        item.loaded = item.file.size;
        setItem(item, "done", `Guardado en ${data.path}`);
      } else {
        if (xhr.status === 401) logout("Tu sesión venció. Volvé a ingresar.");
        setItem(item, "error", data.error || `Error HTTP ${xhr.status}`);
      }
      onProgress();
      resolve();
    };
    xhr.onerror = () => {
      setItem(item, "error", "Se cortó la conexión");
      resolve();
    };
    xhr.onabort = () => {
      setItem(item, "cancelled", "Cancelado");
      resolve();
    };
    xhr.send(item.file);
  });
}

/* ===== Historial ===== */
async function loadHistory() {
  try {
    const items = await api("api/history");
    const list = $("#history");
    list.replaceChildren();
    if (!items.length) {
      list.append(el("li", { className: "muted tiny", textContent: "Todavía no hay subidas." }));
      return;
    }
    items.slice(0, 30).forEach((h) => {
      const name = h.path.split("/").pop();
      const folder = h.path.split("/").slice(0, -1).join("/") || "/";
      list.append(
        el(
          "li",
          { title: h.path },
          el("span", { className: `src ${h.source}`, textContent: h.source === "telegram" ? "TG" : "WEB" }),
          el(
            "div",
            { className: "h-body" },
            el("span", { className: "name", textContent: name }),
            el("span", { className: "muted tiny", textContent: `${folder} · ${formatBytes(h.size)} · ${h.user || ""}` })
          ),
          el("span", { className: "muted tiny when", textContent: timeAgo(h.at) })
        )
      );
    });
  } catch {
    /* ignore */
  }
}
$("#refreshHistory").addEventListener("click", () => {
  loadHistory();
  loadStatus();
});
setInterval(() => {
  if (token && !$("#appView").hidden && !uploading) {
    loadHistory();
    loadStatus();
  }
}, 30000);

/* ===== Lectura de carpetas arrastradas ===== */
async function filesFromItems(items) {
  const entries = items.map((i) => i.webkitGetAsEntry?.()).filter(Boolean);
  const files = [];
  for (const entry of entries) files.push(...(await readEntry(entry)));
  return files;
}
async function readEntry(entry, prefix = "") {
  if (entry.isFile) {
    const file = await new Promise((res, rej) => entry.file(res, rej));
    file.relativePath = `${prefix}${file.name}`;
    return [file];
  }
  if (!entry.isDirectory) return [];
  const reader = entry.createReader();
  const children = [];
  let batch;
  do {
    batch = await new Promise((res, rej) => reader.readEntries(res, rej));
    children.push(...batch);
  } while (batch.length);
  const nested = await Promise.all(children.map((c) => readEntry(c, `${prefix}${entry.name}/`)));
  return nested.flat();
}

window.addEventListener("beforeunload", (e) => {
  if (uploading) e.preventDefault();
});

/* ===== Inicio ===== */
if (token) showApp();
else $("#loginView").hidden = false;
