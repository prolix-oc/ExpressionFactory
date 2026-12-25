import { randomBytes, randomInt } from "node:crypto";
import { unzipSync } from "fflate";
import { dimensionsForSize, effectiveSettings, modelSpec, referencesForModel, type ModelId, type ModelReferences } from "../shared/models.js";
import type { AccountAllowance, AnlasBalance, Recipe } from "../shared/project.js";

const origin = "https://image.novelai.net";
const MAX_RESPONSE = 28 * 1024 * 1024;
const MAX_UPSCALE_RESPONSE = 64 * 1024 * 1024;
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

// V5 uses near-one-megapixel, 64-pixel-aligned reference buckets.
const portraitBuckets = [
  [256, 4096], [256, 3840], [256, 3584], [256, 3328], [320, 3264], [320, 3008], [320, 2752],
  [384, 2688], [384, 2496], [384, 2368], [448, 2304], [448, 2176], [448, 2112],
  [512, 2048], [512, 1984], [512, 1920], [512, 1856], [576, 1792], [576, 1728], [576, 1664],
  [640, 1600], [640, 1536], [704, 1472], [704, 1408], [768, 1344], [768, 1280],
  [832, 1216], [896, 1152], [960, 1088],
];
const referenceBuckets = [...portraitBuckets, [1024, 1024], ...portraitBuckets.map(([width, height]) => [height, width])];
// V4.5 letterboxes every Precise Reference onto one of three fixed, black-padded canvases.
const paddedCanvases = [[1024, 1536], [1472, 1472], [1536, 1024]];

export type ReferenceFrame =
  | { kind: "crop"; width: number; height: number; crop: { x: number; y: number; width: number; height: number } }
  | { kind: "pad"; width: number; height: number; fit: { x: number; y: number; width: number; height: number } };

function nearestBucket(buckets: number[][], inputWidth: number, inputHeight: number) {
  const ratio = Math.log(inputWidth / inputHeight);
  const distance = ([width, height]: number[]) => Math.abs(Math.log(width / height) - ratio);
  return buckets.reduce((nearest, candidate) => distance(candidate) < distance(nearest) ? candidate : nearest);
}

/** How a reference image is prepared: V5 crops to a bucket, V4.5 fits and pads onto a fixed canvas. */
export function referenceFrame(model: ModelId, inputWidth: number, inputHeight: number): ReferenceFrame {
  const v5 = modelSpec(model).family === "v5";
  const [width, height] = nearestBucket(v5 ? referenceBuckets : paddedCanvases, inputWidth, inputHeight);
  if (v5) {
    const cropWidth = Math.max(1, Math.min(inputWidth, Math.round(inputHeight * width / height)));
    const cropHeight = Math.max(1, Math.min(inputHeight, Math.round(inputWidth * height / width)));
    return { kind: "crop", width, height, crop: { x: Math.floor((inputWidth - cropWidth) / 2),
      y: Math.floor((inputHeight - cropHeight) / 2), width: cropWidth, height: cropHeight } };
  }
  const scale = Math.min(width / inputWidth, height / inputHeight);
  const fitWidth = Math.max(1, Math.min(width, Math.round(inputWidth * scale)));
  const fitHeight = Math.max(1, Math.min(height, Math.round(inputHeight * scale)));
  return { kind: "pad", width, height, fit: { x: Math.floor((width - fitWidth) / 2),
    y: Math.floor((height - fitHeight) / 2), width: fitWidth, height: fitHeight } };
}

export function isPng(bytes: Uint8Array) {
  return bytes.length >= 24 && pngSignature.every((byte, index) => byte === bytes[index]);
}

export function resolveSeed(seed: number | null) {
  if (seed === null) return randomInt(0, 0x1_0000_0000);
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffff_ffff) {
    throw new Error("Seed must be an integer between 0 and 4294967295.");
  }
  return seed;
}

function referenceCaption(caps: ModelReferences, reference: Recipe["references"][number]) {
  if (reference.type === "outfit") return "costume";
  if (reference.type === "style") return "style";
  return reference.preferSameOutfit && caps.preferSameOutfit ? "character_mainoutfit" : "character";
}

export function generationBody(recipe: Recipe, referenceImages: string[]) {
  const settings = effectiveSettings(recipe.settings);
  const spec = modelSpec(settings.model);
  const referenceSpec = spec.references;
  const references = referencesForModel(settings.model, recipe.references);
  if (references.length !== referenceImages.length) throw new Error("A reference image could not be loaded.");
  const seed = resolveSeed(settings.seed);
  const { width, height } = dimensionsForSize(settings.size);
  const { prompt } = recipe;
  const negative = spec.fixedNegative ?? recipe.negative;
  const parameters = {
    // NovelAI's spec types params_version as a bare integer with no per-model schema, and a measured
    // V5 request ignores it (4, 3, 1 and 0 return identical images). novelai-bridge sends 4 for its
    // V3, V4 and V5 wire profiles alike, so V4.5 takes the same value as V5.
    params_version: 4,
    prompt, width, height, seed, extra_noise_seed: seed,
    steps: settings.steps,
    scale: settings.guidance,
    sampler: settings.sampler,
    noise_schedule: "karras",
    n_samples: 1,
    image_format: "png",
    // V4.5 has no alpha-capable VAE, so it neither asks for straight alpha nor takes the prompt tag.
    ...(spec.alpha ? { straight_alpha: true } : {}),
    use_coords: false,
    ucPreset: spec.fixedNegative ? 0 : 2,
    qualityToggle: false,
    negative_prompt: negative,
    prefer_brownian: true,
    deliberate_euler_ancestral_bug: false,
    v4_prompt: { caption: { base_caption: prompt, char_captions: [] }, use_coords: false, use_order: true },
    v4_negative_prompt: { caption: { base_caption: negative, char_captions: [] }, legacy_uc: false },
    ...(references.length && referenceSpec ? {
      director_reference_images: referenceImages,
      director_reference_descriptions: references.map((reference) => ({
        caption: { base_caption: referenceCaption(referenceSpec, reference), char_captions: [] },
        legacy_uc: false,
      })),
      director_reference_information_extracted: references.map(() => 1),
      director_reference_strength_values: references.map((reference) => reference.strength),
      director_reference_secondary_strength_values: references.map(() => referenceSpec.secondaryStrength),
    } : {}),
  };
  return { model: settings.model, input: prompt, action: "generate", parameters };
}

function explainStatus(status: number, correlation: string) {
  if (status === 401) return "NovelAI rejected this token. Check it in the connection settings.";
  if (status === 402) return "NovelAI reports that the account has insufficient Anlas.";
  if (status === 403) return "This NovelAI account cannot use the requested operation.";
  if (status === 429) return "NovelAI is limiting requests. Wait before trying again.";
  if (status === 400 || status === 422) return "NovelAI rejected the request (" + status + ", request " + correlation + ").";
  return "NovelAI returned HTTP " + status + " (request " + correlation + ").";
}

export async function checkToken(value: string) {
  const token = typeof value === "string" ? value.trim() : "";
  if (token.length < 12 || token.length > 2048 || /\s/.test(token)) throw new Error("Enter a NovelAI Persistent API Token.");
  let response: Response;
  try {
    response = await fetch(origin + "/user/information", {
      headers: { Authorization: "Bearer " + token }, redirect: "error", signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Error("Could not reach NovelAI to verify the token.");
  }
  if (!response.ok) throw new Error(explainStatus(response.status, "connection check"));
  await response.body?.cancel();
  return token;
}

function nonnegative(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : null;
}

function parseAnlas(trainingStepsLeft: unknown): AnlasBalance | null {
  if (!trainingStepsLeft || typeof trainingStepsLeft !== "object") return null;
  const { fixedTrainingStepsLeft, purchasedTrainingSteps } = trainingStepsLeft as Record<string, unknown>;
  const subscription = nonnegative(fixedTrainingStepsLeft);
  const purchased = nonnegative(purchasedTrainingSteps);
  if (subscription === null || purchased === null) return null;
  return { subscription: Math.trunc(subscription), purchased: Math.trunc(purchased) };
}

export async function fetchAccountAllowance(token: string): Promise<AccountAllowance | null> {
  try {
    const response = await fetch(origin + "/user/subscription", {
      headers: { Authorization: "Bearer " + token }, cache: "no-store",
      redirect: "error", signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const subscription = JSON.parse((await readBounded(response, 64 * 1024)).toString("utf8"));
    if (typeof subscription?.tier !== "number") return null;
    const anlas = parseAnlas(subscription.trainingStepsLeft);
    if (subscription.tier !== 3 || subscription.active === false) return { opus: false, v5Available: false, usage: null, anlas };
    if (subscription.active !== true) return null;
    const usage = subscription.usage;
    const v5Available = typeof usage?.isNegative === "boolean" ? !usage.isNegative : null;
    const remainingPercent = v5Available === false ? 0 : nonnegative(usage?.percent);
    if (remainingPercent === null) return { opus: true, v5Available, usage: null, anlas };
    const secondsPerPercent = nonnegative(usage?.timeUntilNextPercent);
    return {
      opus: true,
      v5Available,
      usage: {
        remainingPercent, extraPercent: nonnegative(usage?.purchasedPercent) ?? 0,
        refillPercentPerDay: secondsPerPercent ? nonnegative(86_400 / secondsPerPercent) : null,
      },
      anlas,
    };
  } catch {
    return null;
  }
}

async function readBounded(response: Response, limit: number) {
  if (!response.body) throw new Error("NovelAI returned an empty response.");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) return Buffer.concat(chunks, size);
      size += result.value.length;
      if (size > limit) throw new Error("The NovelAI response exceeded the size limit.");
      chunks.push(result.value);
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function firstPng(archive: Uint8Array, limit = MAX_RESPONSE) {
  if (isPng(archive)) return archive;
  let total = 0;
  const entries = unzipSync(archive, {
    filter(file) {
      if (!file.name.toLowerCase().endsWith(".png")) return false;
      total += file.originalSize;
      if (total > limit) throw new Error("The NovelAI archive exceeded the image size limit.");
      return true;
    },
  });
  const images = Object.values(entries).filter(isPng);
  if (images.length !== 1) throw new Error("NovelAI returned an unexpected image archive.");
  return images[0];
}

export async function generateImage(token: string, recipe: Recipe, references: string[], cancel: AbortSignal) {
  const request = generationBody(recipe, references);
  const png = await requestImage(token, "generate-image", JSON.stringify(request), MAX_RESPONSE, cancel);
  return { png, seed: request.parameters.seed };
}

export async function upscaleImage(token: string, png: Uint8Array, cancel: AbortSignal) {
  const form = new FormData();
  form.append("image", new Blob([new Uint8Array(png)], { type: "image/png" }));
  form.append("request", new Blob([JSON.stringify({
    image: "image", model: "nai-diffusion-5-curated", declared_blur_sigma: 0,
  })], { type: "application/json" }));
  return requestImage(token, "upscale", form, MAX_UPSCALE_RESPONSE, cancel);
}

async function requestImage(token: string, route: "generate-image" | "upscale", body: string | FormData,
  limit: number, cancel: AbortSignal) {
  const timeout = AbortSignal.timeout(150_000);
  const correlation = randomBytes(3).toString("hex");
  const signal = AbortSignal.any([timeout, cancel]);
  try {
    const response = await fetch(origin + "/ai/" + route, {
      method: "POST", signal, redirect: "error",
      headers: { Authorization: "Bearer " + token, Accept: "application/zip", "x-correlation-id": correlation,
        ...(typeof body === "string" ? { "Content-Type": "application/json" } : {}) },
      body,
    }).catch(() => { throw new Error("The NovelAI connection was interrupted. Check your account before retrying."); });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(explainStatus(response.status, correlation));
    }
    const bytes = await readBounded(response, limit);
    const contentType = response.headers.get("Content-Type") ?? "";
    if (contentType.includes("application/json")) {
      const data = JSON.parse(bytes.toString("utf8"));
      const image = data.images?.[0]?.image;
      if (typeof image !== "string") throw new Error("NovelAI returned an unexpected image response.");
      const png = Buffer.from(image, "base64");
      if (!isPng(png)) throw new Error("NovelAI did not return a PNG.");
      return png;
    }
    return firstPng(bytes, limit);
  } catch (error) {
    if (cancel.aborted) {
      const operation = route === "upscale" ? "Upscale" : "Generation";
      throw new Error(operation + " canceled locally. NovelAI may still have processed the request.");
    }
    if (timeout.aborted) throw new Error("NovelAI timed out. Check your account before trying again.");
    throw error;
  }
}
