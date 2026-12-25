import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, net, protocol, safeStorage, shell, type MenuItemConstructorOptions, type NativeImage } from "electron";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Library } from "./library.js";
import { checkToken, fetchAccountAllowance, generateImage, isPng, referenceFrame, upscaleImage, type ReferenceFrame } from "./novelai.js";
import { writeArchive } from "./archives.js";
import { bulkUpscaleTargets, UPSCALE_FACTOR, upscaleAnlas } from "../shared/anlas.js";
import { modelSpec, referencesForModel, type ModelId } from "../shared/models.js";
import {
  buildRecipe, emptyCharacterSlots, findSelection, requireCharacterOutfits, slugify, spriteName,
  type BulkAction, type BulkProgress, type BulkUpdate, type Candidate, type Character, type DesktopAPI,
  type ExportProgress, type Project, type Recipe, type Selection,
} from "../shared/project.js";

const here = dirname(fileURLToPath(import.meta.url));
const rendererPath = join(here, "../renderer/index.html");
const rendererURL = pathToFileURL(rendererPath).href;
const MAX_IMAGE_BYTES = 28 * 1024 * 1024;
let window: BrowserWindow | null = null;
let library: Library;
let token: string | null = null;
let tokenStatus: Awaited<ReturnType<DesktopAPI["load"]>>["token"] = "missing";
let activeImageRequest: AbortController | null = null;
let importingSprite = false;
let bulkProgress: BulkProgress | null = null;
let exportController: AbortController | null = null;

protocol.registerSchemesAsPrivileged([{ scheme: "ef-asset", privileges: { standard: true, secure: true } }]);

function tokenFile() { return join(library.directory, "novelai-token.bin"); }

function hasSecretStore() {
  if (process.platform === "linux" && ["basic_text", "unknown"].includes(safeStorage.getSelectedStorageBackend())) {
    return Promise.resolve(false);
  }
  return safeStorage.isAsyncEncryptionAvailable();
}

async function restoreToken() {
  try {
    const encrypted = await readFile(tokenFile());
    if (!(await hasSecretStore())) return;
    const decoded = await safeStorage.decryptStringAsync(encrypted);
    if (!decoded.result) return;
    token = decoded.result;
    tokenStatus = "saved";
    if (decoded.shouldReEncrypt) await saveToken(token);
  } catch {
    // A locked store or an old unreadable credential can be replaced in Settings.
  }
}

async function saveToken(value: string): Promise<"saved" | "session"> {
  let status: "saved" | "session" = "session";
  try {
    if (await hasSecretStore()) {
      const encrypted = await safeStorage.encryptStringAsync(value);
      await atomicWrite(tokenFile(), encrypted, 0o600);
      status = "saved";
    }
  } catch {
    // A session can still generate when the system's secure store is unavailable.
  }
  if (status === "session") await rm(tokenFile(), { force: true });
  tokenStatus = status;
  token = value;
  return status;
}

async function atomicWrite(path: string, data: Uint8Array, mode = 0o644) {
  const temporary = path + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temporary, data, { flag: "wx", mode });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function writeUnique(directory: string, filename: string, data: Uint8Array) {
  const extension = extname(filename);
  const stem = basename(filename, extension);
  for (let attempt = 0; attempt < 500; attempt++) {
    const path = join(directory, stem + (attempt ? " (" + attempt + ")" : "") + extension);
    try {
      await writeFile(path, data, { flag: "wx" });
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  throw new Error("Could not find an unused file name in the Downloads folder.");
}

async function readLimited(path: string, limit: number) {
  const info = await stat(path);
  if (!info.isFile() || info.size > limit) throw new Error("The selected file exceeds the size limit.");
  const bytes = await readFile(path);
  if (bytes.length > limit) throw new Error("The selected file exceeds the size limit.");
  return bytes;
}

function decodeImage(bytes: Uint8Array) {
  const buffer = Buffer.from(bytes);
  if (isPng(bytes) && buffer.readUInt32BE(16) * buffer.readUInt32BE(20) > 24_000_000) {
    throw new Error("This PNG is too large to open.");
  }
  const image = nativeImage.createFromBuffer(buffer);
  const { width, height } = image.getSize();
  if (image.isEmpty() || width * height > 24_000_000) throw new Error("Choose a valid image of at most 24 megapixels.");
  return image;
}

async function saveFiles(id: string, original: Uint8Array, image: ReturnType<typeof decodeImage>) {
  const { width, height } = image.getSize();
  const thumbnail = Math.max(width, height) > 360
    ? image.resize(width >= height ? { width: 360, quality: "good" } : { height: 360, quality: "good" }) : image;
  await writeFile(library.assetPath(id), original, { flag: "wx" });
  await writeFile(library.assetPath(id, true), thumbnail.toPNG(), { flag: "wx" });
}

function discardFiles(id: string) {
  return Promise.allSettled([rm(library.assetPath(id), { force: true }), rm(library.assetPath(id, true), { force: true })]);
}

async function saveCandidate(
  projectId: string, selection: Parameters<DesktopAPI["generate"]>[1], png: Uint8Array, recipe: Recipe | null,
  source?: Candidate,
) {
  if (!isPng(png)) throw new Error("Expression sprites must be PNG images.");
  const image = decodeImage(png);
  const { width, height } = image.getSize();
  if (source && (width !== source.width * UPSCALE_FACTOR || height !== source.height * UPSCALE_FACTOR)) {
    throw new Error("NovelAI returned an image that does not match the requested 2× resolution.");
  }
  const bitmap = image.toBitmap();
  let hasAlpha = false;
  for (let i = 3; i < bitmap.length; i += 4) {
    if (bitmap[i] < 255) { hasAlpha = true; break; }
  }
  const candidate: Candidate = { id: randomUUID(), createdAt: new Date().toISOString(),
    width, height, hasAlpha, recipe, ...(source ? { upscaledFrom: source.id } : {}) };
  try {
    await saveFiles(candidate.id, png, image);
    return library.addCandidate(projectId, selection, candidate);
  } catch (error) {
    await discardFiles(candidate.id);
    throw error;
  }
}

function runImageRequest<T>(action: (credential: string, signal: AbortSignal) => Promise<T>) {
  const credential = token;
  if (!credential) throw new Error("Connect NovelAI in Settings to use image generation.");
  if (activeImageRequest) throw new Error("A NovelAI image request is already in progress.");
  if (importingSprite) throw new Error("Finish importing the sprite before generating.");
  const controller = new AbortController();
  activeImageRequest = controller;
  return action(credential, controller.signal).finally(() => { activeImageRequest = null; });
}

function requireIdentity(character: Character, model: ModelId) {
  if (!character.prompt && !character.references.length) {
    throw new Error("Add an identity prompt or Character Reference first.");
  }
  const spec = modelSpec(model);
  if (!character.prompt && !spec.references) {
    throw new Error(spec.label + " ignores Precise References. Add an identity prompt or switch models.");
  }
}

/** V4.5 wants an opaque image on one of its three canvases, so fit it and letterbox with black. */
function paddedReference(image: NativeImage, frame: Extract<ReferenceFrame, { kind: "pad" }>) {
  const fitted = image.resize({ width: frame.fit.width, height: frame.fit.height });
  if (fitted.isEmpty()) throw new Error("Could not prepare the reference image.");
  const bitmap = fitted.toBitmap();
  const canvas = Buffer.alloc(frame.width * frame.height * 4);
  for (let y = 0; y < frame.fit.height; y++) {
    const source = y * frame.fit.width * 4;
    bitmap.copy(canvas, ((frame.fit.y + y) * frame.width + frame.fit.x) * 4, source, source + frame.fit.width * 4);
  }
  for (let i = 3; i < canvas.length; i += 4) canvas[i] = 255;
  return nativeImage.createFromBitmap(canvas, { width: frame.width, height: frame.height });
}

async function generateCandidate(projectId: string, selection: Selection, recipe: Recipe, credential: string, signal: AbortSignal) {
  const model = recipe.settings.model;
  const referenceBytes = await Promise.all(referencesForModel(model, recipe.references).map(async ({ assetId }) => {
    if (!library.hasAsset(assetId, "reference")) throw new Error("A reference image is missing from the library.");
    const bytes = await readLimited(library.assetPath(assetId), MAX_IMAGE_BYTES);
    const image = decodeImage(bytes);
    const { width, height } = image.getSize();
    const frame = referenceFrame(model, width, height);
    if (frame.kind === "pad") return paddedReference(image, frame).toPNG().toString("base64");
    if (frame.width === width && frame.height === height) return bytes.toString("base64");
    const fitted = image.crop(frame.crop).resize({ width: frame.width, height: frame.height });
    if (fitted.isEmpty()) throw new Error("Could not prepare the reference image.");
    return fitted.toPNG().toString("base64");
  }));
  signal.throwIfAborted();
  const received = await generateImage(credential, recipe, referenceBytes, signal);
  recipe.settings.seed = received.seed;
  return saveCandidate(projectId, selection, received.png, recipe);
}

async function upscaleCandidate(projectId: string, selection: Selection, source: Candidate, credential: string, signal: AbortSignal) {
  if (!library.hasAsset(source.id, "sprite")) throw new Error("This candidate is no longer available.");
  if (upscaleAnlas(source) === null) throw new Error("This image exceeds NovelAI’s 2× upscale size limit.");
  const png = await readLimited(library.assetPath(source.id), MAX_IMAGE_BYTES);
  signal.throwIfAborted();
  const upscaled = await upscaleImage(credential, png, signal);
  return saveCandidate(projectId, selection, upscaled, source.recipe, source);
}

function publishBulk(progress: BulkProgress, project?: Project) {
  bulkProgress = progress;
  if (window && !window.webContents.isDestroyed()) {
    const update: BulkUpdate = { progress, project };
    window.webContents.send("ef:bulkUpdate", update);
  }
}

function publishExport(progress: ExportProgress) {
  if (window && !window.webContents.isDestroyed()) window.webContents.send("ef:exportUpdate", progress);
}

function updateBulk(change: Partial<BulkProgress>, project?: Project) {
  if (bulkProgress) publishBulk({ ...bulkProgress, ...change }, project);
}

function bulkCharacter(project: Project, characterId: string, outfitIds: string[]) {
  const character = project.characters.find((entry) => entry.id === characterId);
  if (!character) throw new Error("Select a character first.");
  requireCharacterOutfits(character, outfitIds);
  return character;
}

function startBulk(project: Project, character: Character, action: BulkAction, targets: Array<{
  selection: Selection; save: (credential: string, signal: AbortSignal) => Promise<Project>;
}>) {
  if (!targets.length) throw new Error(action === "generate"
    ? "There are no empty slots in the selected outfits."
    : "There are no eligible images to upscale in the selected outfits.");
  const jobs = targets.map(({ selection, save }) => {
    const { outfit, emotion } = findSelection(project, selection);
    return { label: outfit.name + " / " + emotion.name, save };
  });

  const run = runImageRequest(async (credential, signal): Promise<Partial<BulkProgress>> => {
    publishBulk({ action, projectName: project.name, characterName: character.name, total: jobs.length,
      completed: 0, current: null, phase: "running" });
    try {
      for (const [index, job] of jobs.entries()) {
        if (signal.aborted || bulkProgress?.phase === "stopping") return { phase: "stopped", current: null };
        if (token !== credential) throw new Error("The NovelAI connection changed. Start a new bulk run to continue.");
        updateBulk({ current: job.label });
        const updated = await job.save(credential, signal);
        updateBulk({ completed: index + 1 }, updated);
      }
      return { phase: "complete", current: null };
    } catch (error) {
      if (signal.aborted) return { phase: "stopped", current: null };
      return { phase: "failed", error: error instanceof Error ? error.message : "Image request failed." };
    }
  });
  void run.then((result) => updateBulk(result));
}

async function openFile(title: string, name: string, extensions: string[]) {
  const result = await dialog.showOpenDialog(window!, { title, properties: ["openFile"], filters: [{ name, extensions }] });
  return result.canceled ? null : result.filePaths[0];
}

async function importReference(bytes: Uint8Array, filename: string) {
  if (!(bytes instanceof Uint8Array) || bytes.length > MAX_IMAGE_BYTES
    || !(isPng(bytes) || (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff))) {
    throw new Error("Choose a PNG or JPEG reference under 28 MB.");
  }
  if (typeof filename !== "string" || !filename.trim() || filename.length > 255) throw new Error("Invalid reference name.");
  const decoded = decodeImage(bytes);
  const { width, height } = decoded.getSize();
  const image = Math.max(width, height) > 1536 ?
    decoded.resize(width >= height ? { width: 1536 } : { height: 1536 }) : decoded;
  const assetId = randomUUID();
  try {
    await saveFiles(assetId, image.toPNG(), image);
    library.addReference(assetId);
    return { assetId, name: basename(filename), strength: 1 };
  } catch (error) {
    await discardFiles(assetId);
    throw error;
  }
}

function bind<K extends keyof DesktopAPI>(method: K, handler: (...args: Parameters<DesktopAPI[K]>) => ReturnType<DesktopAPI[K]>) {
  ipcMain.handle("ef:" + method, (event, ...args: Parameters<DesktopAPI[K]>) => {
    if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame
      || event.senderFrame.url !== rendererURL) throw new Error("Invalid desktop request.");
    return handler(...args);
  });
}

function registerHandlers() {
  bind("load", async () => ({ projects: library.list(), token: tokenStatus, bulk: bulkProgress }));
  bind("create", async (name) => library.create(name));
  bind("edit", async (projectId, edit) => {
    if (edit.kind === "mergeEmotion" && (activeImageRequest || importingSprite)) {
      throw new Error("Wait for the current image operation to finish.");
    }
    return library.edit(projectId, edit);
  });
  bind("accountAllowance", async () => {
    const credential = token;
    if (!credential) return null;
    const allowance = await fetchAccountAllowance(credential);
    return token === credential ? allowance : null;
  });
  bind("connect", async (value) => saveToken(await checkToken(value)));
  bind("forgetToken", async () => {
    await rm(tokenFile(), { force: true });
    token = null;
    tokenStatus = "missing";
  });
  bind("openLibrary", async () => {
    const error = await shell.openPath(library.directory);
    if (error) throw new Error("Could not open the local library.");
  });
  bind("attachReference", async () => {
    const path = await openFile("Choose reference image", "Reference images", ["png", "jpg", "jpeg"]);
    if (!path) return null;
    return importReference(await readLimited(path, MAX_IMAGE_BYTES), basename(path));
  });
  bind("dropReference", importReference);
  bind("importSprite", async (projectId, selection) => {
    if (activeImageRequest || importingSprite) throw new Error("Wait for the current image operation to finish.");
    findSelection(library.get(projectId), selection);
    importingSprite = true;
    try {
      const path = await openFile("Import expression PNG", "PNG image", ["png"]);
      if (!path) return null;
      return await saveCandidate(projectId, selection, await readLimited(path, MAX_IMAGE_BYTES), null);
    } finally {
      importingSprite = false;
    }
  });
  bind("deleteCandidate", async (projectId, selection, candidateId) => {
    if (activeImageRequest) throw new Error("Wait for the NovelAI image request to finish first.");
    library.deleteCandidate(projectId, selection, candidateId);
    await library.purgeDeletedSprites(candidateId);
    return library.get(projectId);
  });
  bind("clearCandidates", async (projectId, characterId, outfitIds) => {
    if (activeImageRequest || importingSprite) throw new Error("Wait for the current image operation to finish.");
    library.clearCandidates(projectId, characterId, outfitIds);
    await library.purgeDeletedSprites();
    return library.get(projectId);
  });
  bind("deleteEmotion", async (projectId, emotionId) => {
    if (activeImageRequest) throw new Error("Wait for the NovelAI image request to finish first.");
    library.deleteEmotion(projectId, emotionId);
    await library.purgeDeletedSprites();
    return library.get(projectId);
  });
  bind("generate", (projectId, selection, seed) => runImageRequest(async (credential, signal) => {
    const project = library.get(projectId);
    const { character } = findSelection(project, selection);
    requireIdentity(character, project.settings.model);
    return generateCandidate(projectId, selection, buildRecipe(project, selection, seed), credential, signal);
  }));
  bind("generateBulk", async (projectId, characterId, outfitIds = []) => {
    const project = library.get(projectId);
    const character = bulkCharacter(project, characterId, outfitIds);
    requireIdentity(character, project.settings.model);
    const targets = emptyCharacterSlots(project, character, outfitIds).map((selection) => {
      const recipe = buildRecipe(project, selection);
      return { selection, save: (credential: string, signal: AbortSignal) => generateCandidate(projectId, selection, recipe, credential, signal) };
    });
    startBulk(project, character, "generate", targets);
  });
  bind("upscaleBulk", async (projectId, characterId, outfitIds, quotedAnlas) => {
    const project = library.get(projectId);
    const character = bulkCharacter(project, characterId, outfitIds);
    const targets = bulkUpscaleTargets(project, character, outfitIds);
    if (targets.reduce((total, { anlas }) => total + anlas, 0) !== quotedAnlas) {
      throw new Error("The upscale cost changed. Reopen Bulk upscale to review the updated total.");
    }
    startBulk(project, character, "upscale", targets.map(({ selection, source }) => ({
      selection, save: (credential, signal) => upscaleCandidate(projectId, selection, source, credential, signal),
    })));
  });
  bind("stopBulk", async () => {
    if (bulkProgress?.phase === "running") updateBulk({ phase: "stopping" });
  });
  bind("upscale", (projectId, selection, candidateId) => runImageRequest(async (credential, signal) => {
    const { slot } = findSelection(library.get(projectId), selection);
    const source = slot?.candidates.find((candidate) => candidate.id === candidateId);
    if (!source) throw new Error("This candidate is no longer available.");
    return upscaleCandidate(projectId, selection, source, credential, signal);
  }));
  bind("cancel", async () => {
    if (bulkProgress?.phase === "running" || bulkProgress?.phase === "stopping") {
      updateBulk({ phase: "stopping" });
    } else {
      activeImageRequest?.abort();
    }
  });
  bind("exportPack", async (projectId, mode, characterId, outfitId) => {
    if (mode !== "charx" && mode !== "group" && mode !== "portable") throw new Error("Unknown export format.");
    const project = library.get(projectId);
    const basePath = mode === "charx" ? await openFile("Choose the original Lumiverse card", "CHARX card", ["charx"]) : null;
    if (mode === "charx" && !basePath) return null;
    const character = project.characters.find((entry) => entry.id === characterId);
    const outfit = character?.outfits.find((entry) => entry.id === outfitId);
    const title = mode === "group" ? [character?.slug, outfit?.slug].filter(Boolean).join("-") : slugify(project.name);
    const extension = mode === "charx" ? "charx" : "zip";
    const choice = await dialog.showSaveDialog(window!, {
      title: "Export expression pack", defaultPath: (title || "expression_pack") + "." + extension,
      filters: [{ name: mode === "charx" ? "Lumiverse CHARX" : "Expression ZIP", extensions: [extension] }],
    });
    if (choice.canceled || !choice.filePath) return null;
    if (basePath && basePath === choice.filePath) throw new Error("Choose a new file for the updated CHARX.");
    const controller = new AbortController();
    exportController = controller;
    try {
      await writeArchive(choice.filePath, project, mode, (id) => readFile(library.assetPath(id)), {
        characterId, outfitId, basePath: basePath ?? undefined, signal: controller.signal, onProgress: publishExport,
      });
    } finally {
      exportController = null;
    }
    return basename(choice.filePath);
  });
  bind("cancelExport", async () => {
    exportController?.abort();
  });
  bind("downloadCandidate", async (projectId, selection, candidateId) => {
    const { character, outfit, emotion, slot } = findSelection(library.get(projectId), selection);
    if (!slot?.candidates.some((candidate) => candidate.id === candidateId) || !library.hasAsset(candidateId, "sprite")) {
      throw new Error("This candidate is no longer available.");
    }
    const directory = app.getPath("downloads");
    await mkdir(directory, { recursive: true });
    const path = await writeUnique(directory, spriteName(character, outfit, emotion),
      await readFile(library.assetPath(candidateId)));
    return basename(path);
  });
}

async function configureAboutPanel() {
  const metadata = JSON.parse(await readFile(join(app.getAppPath(), "package.json"), "utf8")) as { author: string; homepage: string };
  const author = metadata.author.split("<")[0].trim();
  app.setAboutPanelOptions({
    applicationName: app.getName(),
    applicationVersion: app.getVersion(),
    copyright: `Copyright © ${new Date().getFullYear()} ${author}`,
    authors: [author],
    website: metadata.homepage,
    credits: "Built with Electron, React and Vite. Fonts: Geist and IBM Plex Mono.",
  });
}

// Electron's default menu carries Reload and Toggle Developer Tools; this one keeps the standard
// editing and window roles, which the text fields rely on for their shortcuts, and drops the rest.
function installMenu() {
  const about: MenuItemConstructorOptions = { label: `About ${app.getName()}`, click: () => app.showAboutPanel() };
  const view: MenuItemConstructorOptions = {
    label: "View",
    submenu: [{ role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }, { type: "separator" }, { role: "togglefullscreen" }],
  };
  const template: MenuItemConstructorOptions[] = process.platform === "darwin"
    ? [
        {
          label: app.getName(),
          submenu: [
            about, { type: "separator" }, { role: "services" }, { type: "separator" },
            { role: "hide" }, { role: "hideOthers" }, { role: "unhide" }, { type: "separator" }, { role: "quit" },
          ],
        },
        { role: "fileMenu" }, { role: "editMenu" }, view, { role: "windowMenu" },
      ]
    : [{ role: "fileMenu" }, { role: "editMenu" }, view, { role: "windowMenu" }, { label: "Help", submenu: [about] }];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function openWindow() {
  // Windows would stack its own title bar above the in-app one, so hide the frame and
  // keep the native caption buttons over the app's title bar through the overlay.
  const windows = process.platform === "win32";
  window = new BrowserWindow({
    width: 1310, height: 900, minWidth: 640, minHeight: 540,
    backgroundColor: "#181719", title: "Expression Factory",
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : windows ? "hidden" : "default",
    ...(windows ? { titleBarOverlay: { color: "#222022", symbolColor: "#f2edeb", height: 53 } } : {}),
    webPreferences: {
      preload: join(here, "preload.cjs"), sandbox: true, contextIsolation: true, nodeIntegration: false,
      devTools: !app.isPackaged,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  window.webContents.on("render-process-gone", () => activeImageRequest?.abort());
  window.on("closed", () => { window = null; activeImageRequest?.abort(); });
  void window.loadFile(rendererPath);
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => {
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });
  void app.whenReady().then(async () => {
    library = new Library(join(app.getPath("userData"), "library"));
    void library.purgeDeletedSprites();
    protocol.handle("ef-asset", (request) => {
      const url = new URL(request.url);
      const match = /^\/([a-f\d-]{36})\/(original|thumbnail)$/.exec(url.pathname);
      if (request.method !== "GET" || url.hostname !== "library" || !match || !library.hasAsset(match[1])) {
        return new Response(null, { status: 404 });
      }
      return net.fetch(pathToFileURL(library.assetPath(match[1], match[2] === "thumbnail")).href);
    });
    await restoreToken();
    registerHandlers();
    await configureAboutPanel();
    installMenu();
    openWindow();
    app.on("activate", () => { if (!window) openWindow(); });
  }).catch((error: unknown) => {
    dialog.showErrorBox("Expression Factory", error instanceof Error ? error.message : "Could not open the desktop library.");
    app.quit();
  });
}
app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
