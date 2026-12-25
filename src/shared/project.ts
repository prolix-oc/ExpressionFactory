import { effectiveSettings, modelSpec, type Settings } from "./models.js";

export const DEFAULT_SETTINGS: Settings = {
  model: "nai-diffusion-5-curated", size: "832x1216", sampler: "k_euler_ancestral",
  steps: 28, guidance: 7, seed: null, transparent: true,
};

export const DEFAULT_STYLE_PROMPT =
  "full body, standing, centered, facing viewer, visual novel sprite, entire figure visible from head to toe, hands and feet fully in frame, space above the head and below the feet";

export interface Reference {
  assetId: string;
  name: string;
  strength: number;
  preferSameOutfit?: boolean;
}

export interface Named { id: string; name: string; slug: string }
export interface Outfit extends Named { prompt: string; negative?: string; references: Reference[] }
export interface Character extends Named { prompt: string; negative?: string; references: Reference[]; outfits: Outfit[] }
export interface ExpressionOutfits {
  outfitIds?: string[];
  outfitId?: string; // Scope saved by the single-outfit picker.
}
/** Where a new or reused expression applies: one character's outfits, or every outfit in the project. */
export type ExpressionScope = { kind: "outfits"; outfitIds: string[] } | { kind: "project" };
export interface Emotion extends Named, ExpressionOutfits { prompt: string; negative?: string }
export interface Selection { characterId: string; outfitId: string; emotionId: string }
export interface Recipe {
  settings: Settings;
  prompt: string;
  negative: string;
  references: Array<Reference & { type: "character" | "style" | "outfit" }>;
}
export interface Candidate {
  id: string;
  createdAt: string;
  width: number;
  height: number;
  hasAlpha: boolean;
  recipe: Recipe | null;
  upscaledFrom?: string;
}
export interface Slot {
  override: string;
  candidates: Candidate[];
  approvedId?: string;
}
/** One approved candidate with the archive filename an export gives it. */
export interface ApprovedSprite {
  character: Character;
  outfit: Outfit;
  emotion: Emotion;
  candidate: Candidate;
  filename: string;
}
export interface Project {
  id: string;
  name: string;
  style: string;
  negative: string;
  styleReference: Reference | null;
  settings: Settings;
  characters: Character[];
  emotions: Emotion[];
  slots: Record<string, Slot>;
}

export type Edit =
  | { kind: "pack"; name: string; style: string; negative: string; styleReference: Reference | null }
  | { kind: "addCharacter"; name: string }
  | { kind: "character"; id: string; name: string; slug: string; prompt: string; negative?: string; references: Reference[] }
  | { kind: "addOutfit"; characterId: string; name: string }
  | { kind: "outfit"; characterId: string; id: string; name: string; slug: string; prompt: string; negative?: string; references: Reference[] }
  | { kind: "addEmotion"; name: string; scope: ExpressionScope }
  | { kind: "assignEmotion"; emotionId: string; scope: ExpressionScope }
  | { kind: "emotion"; id: string; name: string; slug: string; prompt: string; negative?: string }
  | { kind: "mergeEmotion"; id: string; duplicateId: string; useDuplicatePrompt: boolean }
  | { kind: "settings"; settings: Settings }
  | { kind: "override"; selection: Selection; prompt: string }
  | { kind: "approve"; selection: Selection; candidateId: string | null }
  | { kind: "approveAllCandidates"; characterId: string }
  | { kind: "approveCandidates"; candidateIds: string[] };

export type ExpressionEdit = Extract<Edit, { kind: "addEmotion" | "assignEmotion" }>;

export type ExportMode = "portable" | "group" | "charx";
export type BulkAction = "generate" | "upscale";
export interface BulkProgress {
  action: BulkAction;
  projectName: string;
  characterName: string;
  total: number;
  completed: number;
  current: string | null;
  phase: "running" | "stopping" | "complete" | "stopped" | "failed";
  error?: string;
}
export interface BulkUpdate { progress: BulkProgress; project?: Project }
/** Entries an export has written so far, with the archive bytes on disk. */
export interface ExportProgress { completed: number; total: number; bytes: number }

export interface OpusUsage {
  remainingPercent: number;
  extraPercent: number;
  refillPercentPerDay: number | null;
}

export interface AnlasBalance {
  subscription: number;
  purchased: number;
}

export interface AccountAllowance {
  /** Active Opus subscription: covers the first image of an eligible generation. */
  opus: boolean;
  /** V5 usage meter still has budget. null when NovelAI reports no meter for the account. */
  v5Available: boolean | null;
  usage: OpusUsage | null;
  anlas: AnlasBalance | null;
}

export interface DesktopAPI {
  load(): Promise<{ projects: Project[]; token: "saved" | "session" | "missing"; bulk: BulkProgress | null }>;
  create(name: string): Promise<Project>;
  edit(projectId: string, edit: Edit): Promise<Project>;
  attachReference(): Promise<Reference | null>;
  dropReference(bytes: Uint8Array, name: string): Promise<Reference>;
  importSprite(projectId: string, selection: Selection): Promise<Project | null>;
  accountAllowance(): Promise<AccountAllowance | null>;
  generate(projectId: string, selection: Selection, seed?: number): Promise<Project>;
  generateBulk(projectId: string, characterId: string, outfitIds?: string[]): Promise<void>;
  upscaleBulk(projectId: string, characterId: string, outfitIds: string[], quotedAnlas: number): Promise<void>;
  stopBulk(): Promise<void>;
  onBulkUpdate(listener: (update: BulkUpdate) => void): () => void;
  upscale(projectId: string, selection: Selection, candidateId: string): Promise<Project>;
  deleteCandidate(projectId: string, selection: Selection, candidateId: string): Promise<Project>;
  clearCandidates(projectId: string, characterId: string, outfitIds?: string[]): Promise<Project>;
  deleteEmotion(projectId: string, emotionId: string): Promise<Project>;
  cancel(): Promise<void>;
  connect(token: string): Promise<"saved" | "session">;
  forgetToken(): Promise<void>;
  exportPack(projectId: string, mode: ExportMode, characterId?: string, outfitId?: string): Promise<string | null>;
  onExportUpdate(listener: (progress: ExportProgress) => void): () => void;
  cancelExport(): Promise<void>;
  downloadCandidate(projectId: string, selection: Selection, candidateId: string): Promise<string>;
  openLibrary(): Promise<void>;
}

export function slugify(name: string) {
  return name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60).replace(/_+$/, "");
}

export function slotKey(selection: Selection) {
  return [selection.characterId, selection.outfitId, selection.emotionId].join("/");
}

export function expressionOutfitIds(scope: ExpressionOutfits) {
  if (scope.outfitIds !== undefined) return scope.outfitIds;
  return scope.outfitId === undefined ? [] : [scope.outfitId];
}

export function expressionsNamed(emotions: Emotion[], name: string) {
  const normalized = name.trim().toLowerCase();
  return emotions.filter((emotion) => emotion.name.toLowerCase() === normalized);
}

function appliesToOutfit(emotion: Emotion, outfitId: string) {
  const outfitIds = expressionOutfitIds(emotion);
  return !outfitIds.length || outfitIds.includes(outfitId);
}

export function emotionsForOutfit(project: Project, outfitId: string) {
  return project.emotions.filter((emotion) => appliesToOutfit(emotion, outfitId));
}

export function characterForOutfits(project: Project, outfitIds: string[]) {
  return project.characters.find((character) =>
    outfitIds.every((id) => character.outfits.some((outfit) => outfit.id === id)));
}

/**
 * The expression an add request resolves to: one already owned by the character that owns the target
 * outfits, otherwise a project-wide one. Undefined means the project needs a new expression.
 */
export function expressionForOutfits(project: Project, name: string, outfitIds: string[]) {
  const character = characterForOutfits(project, outfitIds);
  const matches = expressionsNamed(project.emotions, name);
  const owned = character && matches.find((emotion) => {
    const ids = expressionOutfitIds(emotion);
    return ids.length > 0 && ids.every((id) => character.outfits.some((outfit) => outfit.id === id));
  });
  return owned ?? matches.find((emotion) => !expressionOutfitIds(emotion).length);
}

/** The project-wide expression with this name, if the project already has one. */
export function projectWideExpression(project: Project, name: string) {
  return expressionsNamed(project.emotions, name).find((emotion) => !expressionOutfitIds(emotion).length);
}

/** Same-name copies that can merge without spreading an expression across characters. */
export function mergeableExpressions(project: Project, expression: Emotion) {
  const ids = expressionOutfitIds(expression);
  const character = ids.length ? characterForOutfits(project, ids) : null;
  return expressionsNamed(project.emotions, expression.name).filter((copy) => {
    if (copy.id === expression.id) return false;
    const copyIds = expressionOutfitIds(copy);
    if (!copyIds.length || !ids.length) return true;
    return !!character && copyIds.every((id) => character.outfits.some((outfit) => outfit.id === id));
  });
}

export function characterSlots(project: Project, character: Character, outfitIds: string[] = []) {
  const outfits = outfitIds.length ? character.outfits.filter((outfit) => outfitIds.includes(outfit.id)) : character.outfits;
  return outfits.flatMap((outfit) => emotionsForOutfit(project, outfit.id).map((emotion) =>
    ({ characterId: character.id, outfitId: outfit.id, emotionId: emotion.id })));
}

export function isEmptySlot(project: Project, selection: Selection) {
  return !project.slots[slotKey(selection)]?.candidates.length;
}

export function emptyCharacterSlots(project: Project, character: Character, outfitIds?: string[]) {
  return characterSlots(project, character, outfitIds).filter((selection) => isEmptySlot(project, selection));
}

export function slotsForEmotion(project: Project, emotionId: string) {
  return Object.entries(project.slots).filter(([key]) => key.endsWith("/" + emotionId));
}

export function requireCharacterOutfits(character: Character, outfitIds: string[]) {
  if (!Array.isArray(outfitIds) || [...outfitIds].some((id) => !character.outfits.some((outfit) => outfit.id === id))) {
    throw new Error("Choose outfits for this character.");
  }
}

export function slotsForCharacter(project: Project, characterId: string, outfitIds: string[] = []) {
  return Object.entries(project.slots).filter(([key]) =>
    key.startsWith(characterId + "/") && (!outfitIds.length || outfitIds.includes(key.split("/")[1])));
}

export function findSelection(project: Project, selection: Selection) {
  const character = project.characters.find((character) => character.id === selection.characterId);
  const outfit = character?.outfits.find((outfit) => outfit.id === selection.outfitId);
  const emotion = project.emotions.find((emotion) => emotion.id === selection.emotionId);
  if (!character || !outfit || !emotion) throw new Error("Select an outfit and expression first.");
  if (!appliesToOutfit(emotion, outfit.id)) throw new Error("This expression is unavailable for this outfit.");
  return { character, outfit, emotion, slot: project.slots[slotKey(selection)] };
}

export function spriteName(character: Named, outfit: Named, emotion: Named) {
  return [character.slug, outfit.slug, emotion.slug].join("-") + ".png";
}

function joinPromptParts(parts: Array<string | undefined>) {
  return parts.map((part) => part?.trim().replace(/^[,\s]+|[,\s]+$/g, "")).filter(Boolean).join(", ");
}

export function buildRecipe(project: Project, selection: Selection, seed?: number): Recipe {
  const { character, outfit, emotion, slot } = findSelection(project, selection);
  const settings = effectiveSettings(project.settings);
  if (seed !== undefined) settings.seed = seed;
  const references: Recipe["references"] = [];
  const preferSameOutfit = !outfit.prompt.trim() && !outfit.references.length;
  for (const reference of character.references) {
    references.push({ ...reference, type: "character",
      preferSameOutfit: !!reference.preferSameOutfit && preferSameOutfit });
  }
  for (const reference of outfit.references) {
    references.push({ ...reference, type: "outfit" });
  }
  if (project.styleReference) references.push({ ...project.styleReference, type: "style" });
  const spec = modelSpec(settings.model);
  const prompt = joinPromptParts(["solo", character.prompt, outfit.prompt, slot?.override.trim() || emotion.prompt,
    project.style, settings.transparent && spec.alpha ? "transparent background" : ""]);
  const negative = spec.fixedNegative ? ""
    : joinPromptParts([project.negative, character.negative, outfit.negative, emotion.negative]);
  return {
    settings, prompt, negative, references,
  };
}

export function approvedSprites(project: Project, characterId?: string, outfitId?: string): ApprovedSprite[] {
  return project.characters.filter((character) => !characterId || character.id === characterId).flatMap((character) =>
    character.outfits.filter((outfit) => !outfitId || outfit.id === outfitId).flatMap((outfit) => emotionsForOutfit(project, outfit.id).flatMap((emotion) => {
      const slot = project.slots[slotKey({ characterId: character.id, outfitId: outfit.id, emotionId: emotion.id })];
      const candidate = slot?.candidates.find((entry) => entry.id === slot.approvedId);
      return candidate ? [{ character, outfit, emotion, candidate, filename: spriteName(character, outfit, emotion) }] : [];
    })));
}

export function assetURL(id: string, thumbnail = false) {
  return "ef-asset://library/" + id + (thumbnail ? "/thumbnail" : "/original");
}
