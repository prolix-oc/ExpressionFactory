import { contextBridge, ipcRenderer } from "electron";
import type { BulkUpdate, DesktopAPI, ExportProgress } from "../shared/project.js";

const invoke = <K extends keyof DesktopAPI>(name: K, ...args: Parameters<DesktopAPI[K]>): ReturnType<DesktopAPI[K]> =>
  ipcRenderer.invoke("ef:" + name, ...args) as ReturnType<DesktopAPI[K]>;

const bridge: DesktopAPI = {
  load: () => invoke("load"),
  create: (name) => invoke("create", name),
  edit: (id, edit) => invoke("edit", id, edit),
  attachReference: () => invoke("attachReference"),
  dropReference: (bytes, name) => invoke("dropReference", bytes, name),
  importSprite: (id, selection) => invoke("importSprite", id, selection),
  accountAllowance: () => invoke("accountAllowance"),
  generate: (id, selection, seed) => invoke("generate", id, selection, seed),
  generateBulk: (id, characterId, outfitIds) => invoke("generateBulk", id, characterId, outfitIds),
  upscaleBulk: (id, characterId, outfitIds, quotedAnlas) => invoke("upscaleBulk", id, characterId, outfitIds, quotedAnlas),
  stopBulk: () => invoke("stopBulk"),
  onBulkUpdate: (listener) => {
    const receive = (_event: Electron.IpcRendererEvent, update: BulkUpdate) => listener(update);
    ipcRenderer.on("ef:bulkUpdate", receive);
    return () => { ipcRenderer.off("ef:bulkUpdate", receive); };
  },
  upscale: (id, selection, candidateId) => invoke("upscale", id, selection, candidateId),
  deleteCandidate: (id, selection, candidateId) => invoke("deleteCandidate", id, selection, candidateId),
  clearCandidates: (id, characterId, outfitIds) => invoke("clearCandidates", id, characterId, outfitIds),
  deleteEmotion: (id, emotionId) => invoke("deleteEmotion", id, emotionId),
  cancel: () => invoke("cancel"),
  connect: (token) => invoke("connect", token),
  forgetToken: () => invoke("forgetToken"),
  exportPack: (id, mode, characterId, outfitId) => invoke("exportPack", id, mode, characterId, outfitId),
  onExportUpdate: (listener) => {
    const receive = (_event: Electron.IpcRendererEvent, progress: ExportProgress) => listener(progress);
    ipcRenderer.on("ef:exportUpdate", receive);
    return () => { ipcRenderer.off("ef:exportUpdate", receive); };
  },
  cancelExport: () => invoke("cancelExport"),
  downloadCandidate: (id, selection, candidateId) => invoke("downloadCandidate", id, selection, candidateId),
  openLibrary: () => invoke("openLibrary"),
};
contextBridge.exposeInMainWorld("expressionFactory", bridge);
