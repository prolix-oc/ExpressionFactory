import { characterSlots, slotKey, type AccountAllowance, type Candidate, type Character, type Project, type Recipe } from "./project.js";
import { dimensionsForSize, effectiveSettings, modelSpec, referencesForModel, type ModelId } from "./models.js";

const normalPixels = 1_048_576;
export const UPSCALE_FACTOR = 2;
export const MAX_UPSCALE_PIXELS = 3_145_728;

/** Whether Opus covers the first image: V5 draws on the usage meter, older models only need the subscription. */
function allowanceCoverage(model: ModelId, allowance: Pick<AccountAllowance, "opus" | "v5Available"> | null) {
  if (!allowance) return null;
  return modelSpec(model).metered ? allowance.v5Available : allowance.opus;
}

export function estimateGenerationAnlas(recipe: Recipe, allowance: Pick<AccountAllowance, "opus" | "v5Available"> | null) {
  const { model, size, steps } = effectiveSettings(recipe.settings);
  const spec = modelSpec(model);
  const { width, height } = dimensionsForSize(size);
  const pixels = width * height;
  const references = referencesForModel(model, recipe.references).length * 5;
  const eligible = pixels <= normalPixels && steps <= 28;
  const coverage = allowanceCoverage(model, allowance);
  const usesAllowance = eligible && coverage === true;
  if (usesAllowance) return { total: references, references, usesAllowance, eligibilityUnknown: false };

  // NovelAI's image generation interface prices the base formula, then the model multiplier.
  const { multiplier, pricingSteps = steps, divisor = 1 } = spec.pricing;
  const subtotal = (2.951823174884865e-6 + 5.753298233447344e-7 * pricingSteps) * pixels;
  const base = divisor === 1 ? Math.ceil(subtotal) : subtotal / divisor;
  const total = Math.max(2, Math.ceil(base * multiplier)) + references;
  return { total, references, usesAllowance, eligibilityUnknown: eligible && coverage === null };
}

export function upscaleAnlas({ width, height }: Pick<Candidate, "width" | "height">) {
  const pixels = width * height;
  if (pixels <= 0 || pixels > MAX_UPSCALE_PIXELS) return null;
  if (pixels <= normalPixels) return 1;
  if (pixels <= 1_747_627) return 2;
  if (pixels <= 2_446_678) return 3;
  return 4;
}

export function bulkUpscaleTargets(project: Project, character: Character, outfitIds?: string[]) {
  return characterSlots(project, character, outfitIds).flatMap((selection) => {
    const slot = project.slots[slotKey(selection)];
    if (!slot) return [];
    const source = slot.candidates.find((candidate) => candidate.id === slot.approvedId)
      ?? slot.candidates.find((candidate) => !candidate.upscaledFrom);
    if (!source || source.upscaledFrom || slot.candidates.some((candidate) => candidate.upscaledFrom === source.id)) return [];
    const anlas = upscaleAnlas(source);
    return anlas === null ? [] : [{ selection, source, anlas }];
  });
}

/** Candidates a bulk upscale run saved: each 2× result of one of the run's source images. */
export function upscaleResults(project: Project, sourceIds: ReadonlySet<string>) {
  return Object.values(project.slots).flatMap((slot) => slot.candidates
    .filter((candidate) => candidate.upscaledFrom && sourceIds.has(candidate.upscaledFrom))
    .map((candidate) => candidate.id));
}

/** Offered upscale candidates that still exist in the project and are not yet approved. */
export function pendingUpscaleIds(project: Project, candidateIds: readonly string[]) {
  if (!candidateIds.length) return [];
  const wanted = new Set(candidateIds);
  const pending: string[] = [];
  for (const slot of Object.values(project.slots)) {
    for (const candidate of slot.candidates) {
      if (wanted.delete(candidate.id) && candidate.id !== slot.approvedId) pending.push(candidate.id);
      if (!wanted.size) return pending;
    }
  }
  return pending;
}
