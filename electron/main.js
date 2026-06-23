const { app, BrowserWindow, ipcMain, desktopCapturer } = require("electron");
const fs = require("fs");
const http = require("http");
const https = require("https");
const net = require("net");
const path = require("path");
const { TextDecoder, promisify } = require("util");
const stream = require("stream");
const yauzl = require("yauzl");

let localServer = null;
let localResourceServer = null;
let localResourcePort = 0;
let isQuitting = false;
let resourceBootstrapStatus = {
  ready: false,
  percent: 0,
  downloadedBytes: 0,
  totalBytes: 0,
  message: "正在准备本机资源...",
  error: ""
};

const DEFAULT_BACKEND_PORT = 3030;
const MAX_PORT_ATTEMPTS = 50;
const RESOURCE_READY_VERSION = 2;
const RESOURCE_ENTRY_CHARSET = "gbk";
const RESOURCE_BOOTSTRAP_CONFIG_CANDIDATES = [
  process.env.AOLA_RESOURCE_BOOTSTRAP_CONFIG,
  path.join(process.resourcesPath || "", "resource-bootstrap.config.json"),
  path.join(path.dirname(process.execPath || ""), "resource-bootstrap.config.json"),
  path.join(__dirname, "../resource-bootstrap.config.json")
].filter(Boolean);
const RESOURCE_PATH_PREFIXES = [
  "BGM/",
  "boss-level/",
  "fight-ui/",
  "hub 守护者联盟勋章/",
  "pet-action/",
  "pet-img/",
  "pet-state/",
  "skill-effect/",
  "skill-effect-fullscreen/",
  "time-tunnel-environments/",
  "type/",
  "type-transparent/",
  "ui/",
  "地台boss/",
  "小图标/"
];
const STATIC_RESOURCE_SEGMENTS = RESOURCE_PATH_PREFIXES.map((prefix) => prefix.replace(/\/+$/g, ""));
const REQUIRED_DESKTOP_RESOURCE_FILES = [
  path.join("ui", "Aola-Star-Hub-bg.png"),
  path.join("ui", "背景", "hub-main.png")
];
const RESOURCE_LOG_LIMIT = 120;
let resourceLogCount = 0;
const RESOURCE_CONTENT_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".gif": "image/gif",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".webp": "image/webp"
};

const readJsonFile = (file, fallback) => {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
};

const readResourceBootstrapConfig = () => {
  for (const file of RESOURCE_BOOTSTRAP_CONFIG_CANDIDATES) {
    const config = readJsonFile(file, null);
    if (config) return config;
  }
  return {};
};

const ensureDir = (dir) => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
};

const logResourceRequest = (message) => {
  if (resourceLogCount >= RESOURCE_LOG_LIMIT) return;
  resourceLogCount += 1;
  console.log(message);
  if (resourceLogCount === RESOURCE_LOG_LIMIT) {
    console.log("[resource:log-muted] further resource request logs are muted");
  }
};

const pipeline = promisify(stream.pipeline);
const openZip = promisify(yauzl.open);
const zipEntryNameDecoder = new TextDecoder(RESOURCE_ENTRY_CHARSET);

const desktopAppUrl = () => {
  const config = readResourceBootstrapConfig();
  return String(process.env.AOLA_DESKTOP_APP_URL || config.desktopAppUrl || "").trim();
};

const shouldUseRemoteDesktopPage = () => {
  const config = readResourceBootstrapConfig();
  const explicit = String(process.env.AOLA_DESKTOP_USE_REMOTE_PAGE || config.desktopUseRemotePage || "").trim().toLowerCase();
  if (explicit) return explicit === "true";
  return Boolean(String(process.env.AOLA_DESKTOP_APP_URL || config.desktopAppUrl || "").trim());
};

const defaultResourceZipUrl = (appUrl) => {
  try {
    return appUrl ? new URL("/resource.zip", appUrl).href : "";
  } catch {
    return "";
  }
};

const desktopResourceConfig = (appUrl = "") => {
  const config = readResourceBootstrapConfig();
  const resourceZipUrl = String(process.env.AOLA_RESOURCE_ZIP_URL || config.resourceZipUrl || defaultResourceZipUrl(appUrl)).trim();
  const resourceDir = process.env.AOLA_DESKTOP_RESOURCE_DIR || path.join(app.getPath("userData"), "resources");
  return {
    enabled: String(process.env.AOLA_DESKTOP_RESOURCE_BOOTSTRAP || config.desktopEnabled || config.enabled || (resourceZipUrl ? "true" : "false")) !== "false",
    resourceZipUrl,
    resourceDir,
    zipFile: path.join(app.getPath("userData"), "resource.zip"),
    readyFile: path.join(resourceDir, ".resource-ready.json")
  };
};

const isDesktopResourceReady = (config) => {
  const ready = readJsonFile(config.readyFile, null);
  if (!ready || ready.ok !== true) return false;
  if (Number(ready.version) !== RESOURCE_READY_VERSION) return false;
  if (String(ready.resourceEntryCharset || "").toLowerCase() !== RESOURCE_ENTRY_CHARSET) return false;
  return REQUIRED_DESKTOP_RESOURCE_FILES.every((rel) => fs.existsSync(path.join(config.resourceDir, rel)));
};

const escapeHtml = (value) => String(value || "")
  .replace(/&/g, "&amp;")
  .replace(/</g, "&lt;")
  .replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;");

const desktopLoadingHtml = () => `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Aola Star Hub</title>
  <style>
    html, body { margin: 0; width: 100%; height: 100%; background: #020617; font-family: "Microsoft YaHei", system-ui, sans-serif; }
    body { display: flex; align-items: center; justify-content: center; color: #dff7ff; }
    .card { width: min(420px, calc(100vw - 32px)); border: 1px solid rgba(125, 211, 252, .32); border-radius: 18px; background: rgba(15, 23, 42, .9); box-shadow: 0 24px 60px rgba(0,0,0,.34); padding: 22px 24px; }
    .title { font-size: 22px; font-weight: 950; color: #fff; }
    .text { margin-top: 8px; min-height: 20px; font-size: 12px; font-weight: 800; color: rgba(207, 250, 254, .78); }
    .track { position: relative; margin-top: 16px; height: 10px; overflow: hidden; border-radius: 999px; background: rgba(15, 23, 42, .96); border: 1px solid rgba(125, 211, 252, .22); }
    .bar { width: 0%; height: 100%; border-radius: inherit; background: linear-gradient(90deg, #22d3ee, #a3e635); transition: width .18s ease; }
    .bar.indeterminate { width: 34%; animation: indeterminate 1.35s ease-in-out infinite; }
    @keyframes indeterminate {
      0% { transform: translateX(-120%); }
      100% { transform: translateX(320%); }
    }
    .percent { margin-top: 10px; text-align: right; font-size: 12px; font-weight: 950; color: #a7f3d0; }
    .error { margin-top: 12px; white-space: pre-wrap; font: 12px/1.5 Consolas, monospace; color: #fecaca; }
  </style>
</head>
<body>
  <div class="card">
    <div class="title">Aola Star Hub</div>
    <div id="text" class="text">正在准备本机资源...</div>
    <div class="track"><div id="bar" class="bar"></div></div>
    <div id="percent" class="percent">0%</div>
    <div id="error" class="error"></div>
  </div>
  <script>
    const text = document.getElementById("text");
    const bar = document.getElementById("bar");
    const percent = document.getElementById("percent");
    const error = document.getElementById("error");
    const formatBytes = (bytes) => {
      const value = Math.max(0, Number(bytes) || 0);
      if (value >= 1024 * 1024 * 1024) return (value / 1024 / 1024 / 1024).toFixed(2) + " GB";
      if (value >= 1024 * 1024) return (value / 1024 / 1024).toFixed(1) + " MB";
      if (value >= 1024) return (value / 1024).toFixed(1) + " KB";
      return value + " B";
    };
    const renderProgress = (status) => {
      const pct = Math.max(0, Math.min(100, Number(status && status.percent) || 0));
      const downloadedBytes = Math.max(0, Number(status && status.downloadedBytes) || 0);
      const totalBytes = Math.max(0, Number(status && status.totalBytes) || 0);
      const hasKnownTotal = totalBytes > 0;
      text.textContent = status && status.message ? status.message : "正在准备本机资源...";
      bar.classList.toggle("indeterminate", !hasKnownTotal && downloadedBytes > 0 && pct < 88);
      bar.style.width = hasKnownTotal || pct >= 88 ? pct + "%" : "";
      percent.textContent = hasKnownTotal
        ? pct + "%"
        : (downloadedBytes > 0 ? "已下载 " + formatBytes(downloadedBytes) : pct + "%");
      if (status && status.error) error.textContent = status.error;
    };
    window.aolaDesktop.onResourceBootstrapProgress(renderProgress);
    window.aolaDesktop.getResourceBootstrapStatus().then(renderProgress).catch(() => {});
  </script>
</body>
</html>`;

const installLocalResourceInterceptor = (win, resourceDir) => {
  const ses = win && win.webContents && win.webContents.session;
  if (!ses || !resourceDir || !localResourcePort) return;
  const root = path.resolve(resourceDir);
  ses.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*"] }, (details, callback) => {
    try {
      const parsed = new URL(details.url);
      if (parsed.hostname === "127.0.0.1" && Number(parsed.port) === localResourcePort) {
        callback({});
        return;
      }
      const rawRel = decodeURIComponent(parsed.pathname).replace(/^\/+/, "").replace(/^resource\/+/i, "");
      const rel = getStaticResourceEntryPath(rawRel);
      if (!rel) {
        callback({});
        return;
      }
      const localFile = path.resolve(root, rel);
      if (!localFile.startsWith(`${root}${path.sep}`) || !fs.existsSync(localFile)) {
        logResourceRequest(`[resource:miss] ${parsed.pathname} -> ${localFile}`);
        callback({});
        return;
      }
      const localUrl = new URL(`http://127.0.0.1:${localResourcePort}/resource/${rel.split("/").map(encodeURIComponent).join("/")}`);
      if (parsed.search) localUrl.search = parsed.search;
      logResourceRequest(`[resource:hit] ${parsed.pathname} -> ${localUrl.href}`);
      callback({ redirectURL: localUrl.href });
    } catch {
      callback({});
    }
  });
};

const findLocalFileByName = (dir, filename, depth = 0) => {
  if (!dir || !filename || depth > 6) return "";
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isFile() && entry.name === filename) return file;
      if (entry.isDirectory()) {
        const hit = findLocalFileByName(file, filename, depth + 1);
        if (hit) return hit;
      }
    }
  } catch {
  }
  return "";
};

const resolveLocalResourceFile = (resourceDir, requestUrl) => {
  const parsed = new URL(requestUrl, "http://127.0.0.1");
  const rawRel = decodeURIComponent(parsed.pathname).replace(/^\/+/, "").replace(/^resource\/+/i, "");
  const rel = getStaticResourceEntryPath(rawRel);
  if (!rel) return "";
  const root = path.resolve(resourceDir);
  const file = path.resolve(root, rel);
  if (file !== root && file.startsWith(`${root}${path.sep}`) && fs.existsSync(file) && fs.statSync(file).isFile()) {
    return file;
  }
  if (rel.endsWith("/hub-main.png")) {
    const fallback = findLocalFileByName(root, "hub-main.png");
    if (fallback && fallback.startsWith(`${root}${path.sep}`)) return fallback;
  }
  return "";
};

const startLocalResourceServer = async (resourceDir) => {
  if (localResourceServer && localResourcePort) return localResourcePort;
  const preferredPort = Number(process.env.AOLA_DESKTOP_RESOURCE_PORT) || 3040;
  const port = await findAvailableBackendPort(preferredPort);
  localResourceServer = http.createServer((req, res) => {
    const file = resolveLocalResourceFile(resourceDir, req.url || "/");
    if (!file) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      res.end("Not found");
      return;
    }
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      "Content-Type": RESOURCE_CONTENT_TYPES[ext] || "application/octet-stream",
      "Cache-Control": "public, max-age=31536000, immutable",
      "Access-Control-Allow-Origin": "*"
    });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise((resolve, reject) => {
    localResourceServer.once("error", reject);
    localResourceServer.listen(port, "127.0.0.1", resolve);
  });
  localResourcePort = port;
  console.log(`[resource:server] local resource server running at http://127.0.0.1:${port}/resource/`);
  return port;
};

const normalizeZipEntryName = (entryName) => {
  const raw = Buffer.isBuffer(entryName)
    ? zipEntryNameDecoder.decode(entryName)
    : String(entryName || "");
  return raw.replace(/\\/g, "/").replace(/^\/+/, "");
};

const getStaticResourceEntryPath = (entryName) => {
  const normalized = String(entryName || "");
  if (!normalized || normalized.includes("../")) return "";
  const parts = normalized.split("/").filter(Boolean);
  const index = parts.findIndex((part) => STATIC_RESOURCE_SEGMENTS.includes(part));
  if (index < 0) return "";
  return parts.slice(index).join("/");
};

const extractDesktopResources = async (zipFile, resourceDir, onProgress = null) => {
  ensureDir(resourceDir);
  const zip = await openZip(zipFile, { lazyEntries: true, decodeStrings: false });
  let extractedCount = 0;
  let skippedCount = 0;
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      zip.close();
      reject(err);
    };
    zip.on("error", fail);
    zip.on("close", () => {
      if (settled) return;
      settled = true;
      resolve({ extractedCount, skippedCount });
    });
    zip.on("entry", async (entry) => {
      try {
        const entryName = normalizeZipEntryName(entry.fileName);
        const rel = getStaticResourceEntryPath(entryName);
        const isDir = entryName.endsWith("/");
        if (!rel) {
          skippedCount += 1;
          zip.readEntry();
          return;
        }
        const target = path.resolve(resourceDir, rel);
        const root = path.resolve(resourceDir);
        if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
          skippedCount += 1;
          zip.readEntry();
          return;
        }
        if (isDir) {
          ensureDir(target);
          zip.readEntry();
          return;
        }
        ensureDir(path.dirname(target));
        const readStream = await promisify(zip.openReadStream.bind(zip))(entry);
        await pipeline(readStream, fs.createWriteStream(target));
        extractedCount += 1;
        if (typeof onProgress === "function" && extractedCount % 200 === 0) {
          onProgress({ extractedCount, skippedCount });
        }
        zip.readEntry();
      } catch (err) {
        fail(err);
      }
    });
    zip.readEntry();
  });
};

const emitResourceProgress = (win, payload) => {
  resourceBootstrapStatus = {
    ...resourceBootstrapStatus,
    ...(payload || {})
  };
  if (!win || win.isDestroyed()) return;
  win.webContents.send("aola:resource-bootstrap-progress", resourceBootstrapStatus);
};

const clearResourceRequestCache = async (win) => {
  const ses = win && win.webContents && win.webContents.session;
  if (!ses) return;
  try {
    await ses.clearCache();
    await ses.clearStorageData({
      storages: [
        "appcache",
        "cachestorage",
        "cookies",
        "filesystem",
        "indexdb",
        "localstorage",
        "shadercache",
        "serviceworkers"
      ]
    });
  } catch (err) {
    console.warn("[cache:clear-failed]", err);
  }
};

const downloadFile = (url, outFile, onProgress, redirectCount = 0) => new Promise((resolve, reject) => {
  if (redirectCount > 5) return reject(new Error("Too many redirects while downloading resource.zip."));
  const parsed = new URL(url);
  const client = parsed.protocol === "http:" ? http : https;
  ensureDir(path.dirname(outFile));
  const tempFile = `${outFile}.download`;
  const req = client.get(parsed, (res) => {
    if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
      res.resume();
      const nextUrl = new URL(res.headers.location, parsed).href;
      downloadFile(nextUrl, outFile, onProgress, redirectCount + 1).then(resolve, reject);
      return;
    }
    if (res.statusCode < 200 || res.statusCode >= 300) {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => reject(new Error(`Download failed with ${res.statusCode}: ${Buffer.concat(chunks).toString("utf8").slice(0, 300)}`)));
      return;
    }
    const total = Number(res.headers["content-length"]) || 0;
    let downloaded = 0;
    const stream = fs.createWriteStream(tempFile);
    res.on("data", (chunk) => {
      downloaded += chunk.length;
      if (typeof onProgress === "function") onProgress(downloaded, total);
    });
    stream.on("error", reject);
    res.on("error", reject);
    stream.on("finish", () => {
      fs.renameSync(tempFile, outFile);
      resolve({ downloadedBytes: downloaded, totalBytes: total });
    });
    res.pipe(stream);
  });
  req.on("error", reject);
});

const ensureDesktopResources = async (win, appUrl = "") => {
  const config = desktopResourceConfig(appUrl);
  if (!config.enabled) {
    emitResourceProgress(win, { ready: true, percent: 100, downloadedBytes: 0, totalBytes: 0, message: "资源引导未启用。" });
    return config;
  }
  process.env.AOLA_STATIC_RESOURCE_DIR = config.resourceDir;
  if (isDesktopResourceReady(config)) {
    emitResourceProgress(win, { ready: true, percent: 100, downloadedBytes: 0, totalBytes: 0, message: "本机资源已准备完成。" });
    return config;
  }
  if (!config.resourceZipUrl) {
    throw new Error("请在 resource-bootstrap.config.json 中配置 resourceZipUrl。");
  }
  ensureDir(config.resourceDir);
  emitResourceProgress(win, { ready: false, percent: 1, downloadedBytes: 0, totalBytes: 0, message: "正在下载资源包..." });
  await downloadFile(config.resourceZipUrl, config.zipFile, (downloaded, total) => {
    const percent = total > 0 ? Math.max(1, Math.min(82, Math.floor((downloaded / total) * 82))) : 8;
    emitResourceProgress(win, {
      ready: false,
      percent,
      downloadedBytes: downloaded,
      totalBytes: total,
      message: total > 0
        ? `正在下载资源包 ${Math.floor(downloaded / 1024 / 1024)}MB / ${Math.floor(total / 1024 / 1024)}MB`
        : `正在下载资源包，已下载 ${Math.floor(downloaded / 1024 / 1024)}MB`
    });
  });
  emitResourceProgress(win, { ready: false, percent: 88, message: "正在解压资源包..." });
  const extractResult = await extractDesktopResources(config.zipFile, config.resourceDir, ({ extractedCount }) => {
    emitResourceProgress(win, {
      ready: false,
      percent: 88,
      message: `正在解压资源包，已解压 ${extractedCount} 个资源文件`
    });
  });
  if (!extractResult.extractedCount) {
    throw new Error("资源包中没有找到可用的静态资源目录。");
  }
  fs.writeFileSync(config.readyFile, JSON.stringify({
    ok: true,
    version: RESOURCE_READY_VERSION,
    resourceZipUrl: config.resourceZipUrl,
    resourceEntryCharset: RESOURCE_ENTRY_CHARSET,
    resourceDir: config.resourceDir,
    extractedCount: extractResult.extractedCount,
    skippedCount: extractResult.skippedCount,
    finishedAt: new Date().toISOString()
  }, null, 2), "utf8");
  emitResourceProgress(win, { ready: true, percent: 100, message: "本机资源已准备完成。" });
  return config;
};

const normalizePort = (value) => {
  const port = Number(value) || DEFAULT_BACKEND_PORT;
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : DEFAULT_BACKEND_PORT;
};

const isPortAvailable = (port) => new Promise((resolve) => {
  const probe = net.createServer();
  probe.once("error", () => resolve(false));
  probe.once("listening", () => {
    probe.close(() => resolve(true));
  });
  probe.listen(port);
});

const findAvailableBackendPort = async (preferredPort) => {
  const startPort = normalizePort(preferredPort);
  const endPort = Math.min(startPort + MAX_PORT_ATTEMPTS - 1, 65535);
  for (let port = startPort; port <= endPort; port += 1) {
    if (await isPortAvailable(port)) return port;
  }
  throw new Error(`No available local backend port in range ${startPort}-${endPort}.`);
};

const startLocalBackend = async (remoteAppUrl = "") => {
  process.env.AOLA_DATA_DIR = path.join(app.getPath("userData"), "data");
  process.env.AOLA_STATIC_RESOURCE_DIR = process.env.AOLA_STATIC_RESOURCE_DIR || path.join(app.getPath("userData"), "resources");
  if (remoteAppUrl) {
    try {
      const parsed = new URL(remoteAppUrl);
      process.env.AOLA_REMOTE_APP_ORIGIN = parsed.origin;
      process.env.AOLA_REMOTE_APP_ENTRY_PATH = parsed.pathname || "/aola-star.html";
    } catch {
    }
  }
  const port = await findAvailableBackendPort(process.env.PORT);
  process.env.PORT = String(port);
  const { startServer } = require("../server/index");
  return new Promise((resolve, reject) => {
    try {
      localServer = startServer(port, () => resolve(port));
      localServer.once("error", reject);
    } catch (err) {
      reject(err);
    }
  });
};

const configureDisplayMediaCapture = (win) => {
  const ses = win && win.webContents && win.webContents.session;
  if (!ses || typeof ses.setDisplayMediaRequestHandler !== "function") return;
  ses.setDisplayMediaRequestHandler(async (_request, callback) => {
    try {
      const sources = await desktopCapturer.getSources({
        types: ["screen", "window"],
        thumbnailSize: { width: 0, height: 0 }
      });
      const source = sources.find((item) => item && String(item.id || "").startsWith("screen:")) || sources[0];
      callback(source ? { video: source } : {});
    } catch (err) {
      console.error("[display-media:capture-failed]", err);
      callback({});
    }
  });
};

const createLoadingWindow = () => {
  const loadingWin = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 1024,
    minHeight: 640,
    show: false,
    backgroundColor: "#020617",
    icon: path.join(__dirname, "../build/Aola-Star-Hub-icon.ico"),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, "preload.js")
    }
  });
  loadingWin.setMenuBarVisibility(false);
  loadingWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(desktopLoadingHtml())}`);
  loadingWin.once("ready-to-show", () => {
    if (!loadingWin.isDestroyed()) loadingWin.show();
  });
  return loadingWin;
};

const closeLoadingWindow = (loadingWin) => {
  if (!loadingWin || loadingWin.isDestroyed()) return;
  loadingWin.destroy();
};

const createWindow = (targetUrl) => {
  const loadingWin = createLoadingWindow();
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 1024,
    minHeight: 640,
    show: false,
    icon: path.join(__dirname, "../build/Aola-Star-Hub-icon.ico"),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: false,
      preload: path.join(__dirname, "preload.js")
    }
  });
  win.setBackgroundColor("#020617");
  configureDisplayMediaCapture(win);
  win.__allowCloseAfterSave = false;
  win.on("close", (event) => {
    if (isQuitting || win.__allowCloseAfterSave || win.isDestroyed()) return;
    event.preventDefault();
    let finished = false;
    const finishClose = () => {
      if (finished || win.isDestroyed()) return;
      finished = true;
      win.__allowCloseAfterSave = true;
      win.close();
    };
    const timeout = setTimeout(finishClose, 5000);
    ipcMain.once(`aola:auto-save-done:${win.id}`, () => {
      clearTimeout(timeout);
      finishClose();
    });
    win.webContents.send("aola:auto-save-before-close", { windowId: win.id });
  });
  win.webContents.on("console-message", (_event, level, message, line, sourceId) => {
    console.log(`[renderer:${level}] ${message} (${sourceId}:${line})`);
  });
  win.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL) => {
    console.error(`[renderer:load-failed] ${errorCode} ${errorDescription} ${validatedURL}`);
  });
  win.webContents.on("render-process-gone", (_event, details) => {
    console.error(`[renderer:gone] ${JSON.stringify(details)}`);
  });
  win.on("unresponsive", () => {
    console.error("[window:unresponsive]");
  });
  const resourceConfig = desktopResourceConfig(targetUrl);
  let mainWindowShown = false;
  let targetPageLoaded = false;
  const showMainWindow = () => {
    if (mainWindowShown || !targetPageLoaded || win.isDestroyed()) return;
    mainWindowShown = true;
    win.show();
    closeLoadingWindow(loadingWin);
  };
  win.once("ready-to-show", () => {
    showMainWindow();
  });
  win.webContents.once("did-finish-load", () => {
    targetPageLoaded = true;
    setTimeout(showMainWindow, 250);
  });
  ensureDesktopResources(loadingWin, targetUrl).then(() => {
    return startLocalResourceServer(resourceConfig.resourceDir);
  }).then(() => {
    installLocalResourceInterceptor(win, resourceConfig.resourceDir);
  }).then(() => {
    if (win.isDestroyed()) return null;
    return win.loadURL(targetUrl);
  }).then(() => {
  }).catch((err) => {
    console.error("[resource-bootstrap:failed]", err);
    emitResourceProgress(loadingWin && !loadingWin.isDestroyed() ? loadingWin : win, {
      ready: false,
      error: err && err.message ? err.message : String(err || "Unknown error"),
      percent: 0,
      message: "资源准备失败。"
    });
  });
};

app.whenReady().then(async () => {
  try {
    ipcMain.handle("aola:resource-bootstrap-status", () => resourceBootstrapStatus);
    const remoteAppUrl = desktopAppUrl();
    const proxiedRemoteAppUrl = shouldUseRemoteDesktopPage() && remoteAppUrl ? remoteAppUrl : "";
    const backendPort = await startLocalBackend(proxiedRemoteAppUrl);
    createWindow(`http://127.0.0.1:${backendPort}/aola-star.html`);
  } catch (err) {
    console.error("[main:backend-start-failed]", err);
    app.quit();
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  isQuitting = true;
  if (localServer) localServer.close();
  if (localResourceServer) localResourceServer.close();
});
