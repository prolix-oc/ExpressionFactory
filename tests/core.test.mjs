import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { Library } from "../dist/main/library.js";
import { writeArchive } from "../dist/main/archives.js";
import { buildRecipe, DEFAULT_SETTINGS, emptyCharacterSlots, slotKey, spriteName } from "../dist/shared/project.js";
import { MODELS, modelSpec } from "../dist/shared/models.js";
import { bulkUpscaleTargets, estimateGenerationAnlas, pendingUpscaleIds, upscaleAnlas, upscaleResults } from "../dist/shared/anlas.js";
import { fetchAccountAllowance, firstPng, generationBody, referenceFrame, upscaleImage } from "../dist/main/novelai.js";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=", "base64");

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "expression-factory-test-"));
  const library = new Library(directory);
  t.after(async () => { library.db.close(); await rm(directory, { recursive: true, force: true }); });
  let project = library.create("Glass Harbor");
  project = library.edit(project.id, { kind: "addCharacter", name: "Mira Vale" });
  project = library.edit(project.id, { kind: "addCharacter", name: "Jun Park" });
  const [mira, jun] = project.characters;
  const neutral = project.emotions[0];
  const select = (character) => ({ characterId: character.id, outfitId: character.outfits[0].id, emotionId: neutral.id });
  return { library, project, mira, jun, select };
}

async function exported(t, project, mode, read, options) {
  const directory = await mkdtemp(join(tmpdir(), "expression-factory-export-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "pack.zip");
  await writeArchive(path, project, mode, read, options);
  return unzipSync(new Uint8Array(await readFile(path)));
}

test("the 29 default expressions use Pulchra's labels and allow custom names", async (t) => {
  const { library, project, mira } = await fixture(t);
  assert.deepEqual(project.emotions.map(({ slug }) => slug).sort(), [
    "admiration", "amusement", "anger", "annoyance", "approval", "caring", "confusion", "curiosity", "desire",
    "disappointment", "disapproval", "disgust", "embarrassment", "excitement", "fear", "gratitude", "grief",
    "joy", "love", "nervousness", "neutral", "optimism", "pride", "ready-to-fight", "realization", "relief",
    "remorse", "sadness", "surprise",
  ]);
  const ready = project.emotions.find((emotion) => emotion.slug === "ready-to-fight");
  library.edit(project.id, { kind: "emotion", ...ready, prompt: "standing, sparring guard" });
  assert.equal(spriteName(mira, mira.outfits[0], ready), "mira_vale-default-ready-to-fight.png");
  const updated = library.edit(project.id, { kind: "addEmotion", name: "Giving a thumbs up", scope: { kind: "outfits", outfitIds: [mira.outfits[0].id] } });
  assert.equal(updated.emotions.at(-1).slug, "giving_a_thumbs_up");
});

test("previously saved single-outfit expressions keep their scope through generation planning and export", async (t) => {
  const { library, project, mira, jun, select } = await fixture(t);
  const named = library.edit(project.id, { kind: "addOutfit", characterId: mira.id, name: "Academy" });
  const academy = named.characters[0].outfits[1];
  const previous = library.edit(project.id, { kind: "addOutfit", characterId: jun.id, name: academy.name });
  const scoped = { id: "legacy-salute", name: "Salute", slug: "salute", prompt: "Salute", outfitId: academy.id };
  const shared = { id: "legacy-wave", name: "Wave", slug: "wave", prompt: "Wave" };
  previous.emotions.push(scoped, shared);
  library.db.prepare("UPDATE projects SET document = ? WHERE id = ?").run(JSON.stringify(previous), project.id);
  library.edit(project.id, { kind: "emotion", ...scoped, prompt: "standing salute" });
  const updated = library.edit(project.id, { kind: "outfit", characterId: mira.id, ...academy,
    name: "Uniform", slug: "uniform", prompt: "academy blazer" });
  const target = { characterId: mira.id, outfitId: academy.id, emotionId: scoped.id };
  const miraJobs = emptyCharacterSlots(updated, updated.characters[0]);
  const junJobs = emptyCharacterSlots(updated, updated.characters[1]);
  assert.deepEqual(miraJobs.filter((job) => job.emotionId === scoped.id), [target]);
  assert.equal(junJobs.some((job) => job.emotionId === scoped.id), false);
  assert.equal(miraJobs.filter((job) => job.emotionId === shared.id).length, 2);
  assert.equal(junJobs.filter((job) => job.emotionId === shared.id).length, 2);
  assert.match(buildRecipe(updated, target).prompt, /academy blazer, standing salute/);

  const id = "00000000-0000-0000-0000-000000000060";
  const candidate = { id, createdAt: "", width: 1, height: 1, hasAlpha: true, recipe: null };
  const wrong = { ...select(mira), emotionId: scoped.id };
  assert.throws(() => library.addCandidate(project.id, wrong, candidate), /unavailable for this outfit/);
  library.addCandidate(project.id, target, candidate);
  library.edit(project.id, { kind: "approveAllCandidates", characterId: mira.id });
  const saved = library.get(project.id);
  assert.equal(saved.emotions.find((item) => item.id === scoped.id).outfitId, academy.id);
  const archive = await exported(t, saved, "portable", async () => png);
  assert.deepEqual(Object.keys(archive), ["mira_vale-uniform-salute.png"]);
  await assert.rejects(exported(t, saved, "group", async () => png, { characterId: mira.id, outfitId: mira.outfits[0].id }), /Approve at least one sprite/);
});

test("one expression can share a prompt across selected outfits and export their own sprites", async (t) => {
  const { library, project, mira, jun } = await fixture(t);
  library.edit(project.id, { kind: "addOutfit", characterId: mira.id, name: "Academy" });
  const configured = library.edit(project.id, { kind: "addOutfit", characterId: mira.id, name: "Festival" });
  const character = configured.characters[0];
  const [, academy, festival] = character.outfits;
  for (const outfitIds of [[academy.id, "missing"], [academy.id, jun.outfits[0].id]]) {
    assert.throws(() => library.edit(project.id, { kind: "addEmotion", name: "Wave", scope: { kind: "outfits", outfitIds } }), /one character in this project/);
  }
  const saved = library.edit(project.id, { kind: "addEmotion", name: "Wave", scope: { kind: "outfits", outfitIds: [academy.id, festival.id, academy.id] } });
  const expression = saved.emotions.at(-1);
  assert.equal(saved.emotions.length, project.emotions.length + 1);
  assert.deepEqual(expression.outfitIds, [academy.id, festival.id]);
  const targets = emptyCharacterSlots(saved, character).filter((job) => job.emotionId === expression.id);
  assert.deepEqual(targets.map((job) => job.outfitId), [academy.id, festival.id]);
  assert.equal(emptyCharacterSlots(saved, jun).some((job) => job.emotionId === expression.id), false);

  const ids = ["61", "62"].map((suffix) => "00000000-0000-0000-0000-0000000000" + suffix);
  for (const [index, target] of targets.entries()) {
    const recipe = buildRecipe(saved, target);
    assert.match(recipe.prompt, /Wave/);
    library.addCandidate(project.id, target, { id: ids[index], createdAt: "", width: 1, height: 1, hasAlpha: true, recipe });
  }
  library.edit(project.id, { kind: "approve", selection: targets[0], candidateId: ids[0] });
  assert.equal(library.get(project.id).slots[slotKey(targets[1])].approvedId, undefined);
  const approved = library.edit(project.id, { kind: "approveAllCandidates", characterId: mira.id });
  const loaded = [];
  const archive = await exported(t, approved, "portable", async (id) => { loaded.push(id); return png; });
  assert.deepEqual(Object.keys(archive), ["mira_vale-academy-wave.png", "mira_vale-festival-wave.png"]);
  assert.deepEqual(loaded, ids);
});

test("adding an existing expression extends the same prompt to the newly selected outfits", async (t) => {
  const { library, project, mira } = await fixture(t);
  library.edit(project.id, { kind: "addOutfit", characterId: mira.id, name: "Academy" });
  library.edit(project.id, { kind: "addOutfit", characterId: mira.id, name: "Festival" });
  const characters = library.get(project.id).characters;
  const [casual, academy, festival] = characters[0].outfits;
  const created = library.edit(project.id, { kind: "addEmotion", name: "Wave", scope: { kind: "outfits", outfitIds: [casual.id] } });
  const wave = created.emotions.at(-1);
  const candidateId = "00000000-0000-0000-0000-000000000063";
  const existingSlot = { characterId: mira.id, outfitId: casual.id, emotionId: wave.id };
  library.addCandidate(project.id, existingSlot, { id: candidateId, width: 1, height: 1, hasAlpha: true, recipe: null, createdAt: "" });
  library.edit(project.id, { kind: "approve", selection: existingSlot, candidateId });
  library.edit(project.id, { kind: "emotion", ...wave, prompt: "waving, smile", negative: "closed eyes" });

  const assigned = library.edit(project.id, { kind: "addEmotion", name: "  wave  ", scope: { kind: "outfits", outfitIds: [academy.id, festival.id] } });
  assert.equal(assigned.emotions.length, created.emotions.length);
  assert.deepEqual(assigned.emotions.at(-1), {
    ...wave, outfitIds: [casual.id, academy.id, festival.id], prompt: "waving, smile", negative: "closed eyes",
  });
  assert.equal(assigned.slots[slotKey(existingSlot)].approvedId, candidateId);
  const targets = emptyCharacterSlots(assigned, characters[0]).filter((slot) => slot.emotionId === wave.id);
  assert.deepEqual(targets.map((slot) => slot.outfitId), [academy.id, festival.id]);
  for (const selection of [...targets, existingSlot]) {
    const recipe = buildRecipe(assigned, selection);
    assert.match(recipe.prompt, /waving, smile/);
    assert.match(recipe.negative, /closed eyes/);
  }
  assert.deepEqual(library.edit(project.id, { kind: "addEmotion", name: "Wave", scope: { kind: "outfits", outfitIds: [academy.id] } }), assigned);
});

test("custom expressions stay inside one character and copy when assigned to another", async (t) => {
  const { library, project, mira, jun } = await fixture(t);
  assert.throws(() => library.edit(project.id, { kind: "addEmotion", name: "Smug", scope: { kind: "outfits", outfitIds: [] } }),
    /Choose an outfit/);
  const created = library.edit(project.id, { kind: "addEmotion", name: "Smug", scope: { kind: "outfits", outfitIds: [mira.outfits[0].id] } });
  const smug = created.emotions.at(-1);
  library.edit(project.id, { kind: "emotion", ...smug, prompt: "smirk, arms crossed" });

  const scoped = library.get(project.id);
  assert.equal(emptyCharacterSlots(scoped, mira).filter((slot) => slot.emotionId === smug.id).length, 1);
  assert.equal(emptyCharacterSlots(scoped, jun).some((slot) => slot.emotionId === smug.id), false);

  const copied = library.edit(project.id, { kind: "assignEmotion", emotionId: smug.id, scope: { kind: "outfits", outfitIds: [jun.outfits[0].id] } });
  const junSmug = copied.emotions.at(-1);
  assert.notEqual(junSmug.id, smug.id);
  assert.equal(junSmug.name, "Smug");
  assert.equal(junSmug.prompt, "smirk, arms crossed");
  assert.deepEqual(junSmug.outfitIds, [jun.outfits[0].id]);
  assert.deepEqual(copied.emotions.find((emotion) => emotion.id === smug.id).outfitIds, [mira.outfits[0].id]);
  assert.throws(() => buildRecipe(copied, { characterId: mira.id, outfitId: mira.outfits[0].id, emotionId: junSmug.id }),
    /unavailable for this outfit/);

  const joy = copied.emotions.find((emotion) => emotion.slug === "joy");
  assert.throws(() => library.edit(project.id, { kind: "assignEmotion", emotionId: joy.id, scope: { kind: "outfits", outfitIds: [jun.outfits[0].id] } }),
    /already available to every outfit/);
  const kept = library.edit(project.id, { kind: "addEmotion", name: joy.name, scope: { kind: "outfits", outfitIds: [mira.outfits[0].id] } });
  assert.deepEqual(kept.emotions.find((emotion) => emotion.id === joy.id), joy);
});

test("sharing an expression with the whole project keeps its prompt and sprites", async (t) => {
  const { library, project, mira, jun } = await fixture(t);
  const created = library.edit(project.id, { kind: "addEmotion", name: "Smug", scope: { kind: "outfits", outfitIds: [mira.outfits[0].id] } });
  const smug = created.emotions.at(-1);
  library.edit(project.id, { kind: "emotion", ...smug, prompt: "smirk, arms crossed" });
  const slot = { characterId: mira.id, outfitId: mira.outfits[0].id, emotionId: smug.id };
  const candidateId = "00000000-0000-0000-0000-000000000064";
  library.addCandidate(project.id, slot, { id: candidateId, width: 1, height: 1, hasAlpha: true, recipe: null, createdAt: "" });
  library.edit(project.id, { kind: "approve", selection: slot, candidateId });

  const shared = library.edit(project.id, { kind: "assignEmotion", emotionId: smug.id, scope: { kind: "project" } });
  const expression = shared.emotions.find((emotion) => emotion.id === smug.id);
  assert.equal(shared.emotions.length, created.emotions.length);
  assert.equal(expression.name, "Smug");
  assert.equal(expression.prompt, "smirk, arms crossed");
  assert.equal(expression.outfitIds, undefined);
  assert.equal(expression.outfitId, undefined);
  assert.equal(shared.slots[slotKey(slot)].approvedId, candidateId);
  for (const character of [mira, jun]) {
    assert.doesNotThrow(() => buildRecipe(shared, { characterId: character.id, outfitId: character.outfits[0].id, emotionId: smug.id }));
  }
  const joy = shared.emotions.find((emotion) => emotion.slug === "joy");
  assert.throws(() => library.edit(project.id, { kind: "assignEmotion", emotionId: joy.id, scope: { kind: "project" } }),
    /already available to every outfit/);
});

test("a project-wide expression is explicit and never duplicates a scoped name", async (t) => {
  const { library, project, mira, jun } = await fixture(t);
  library.edit(project.id, { kind: "addEmotion", name: "Smug", scope: { kind: "outfits", outfitIds: [mira.outfits[0].id] } });
  assert.throws(() => library.edit(project.id, { kind: "addEmotion", name: "Smug", scope: { kind: "project" } }),
    /already exists in this project/);

  const created = library.edit(project.id, { kind: "addEmotion", name: "Salute", scope: { kind: "project" } });
  const salute = created.emotions.at(-1);
  assert.equal(salute.name, "Salute");
  assert.equal(salute.prompt, "Salute");
  assert.equal(salute.outfitIds, undefined);
  assert.equal(created.emotions.length, project.emotions.length + 2);
  for (const character of [mira, jun]) {
    assert.doesNotThrow(() => buildRecipe(created, { characterId: character.id, outfitId: character.outfits[0].id, emotionId: salute.id }));
  }

  const joy = created.emotions.find((emotion) => emotion.slug === "joy");
  assert.deepEqual(library.edit(project.id, { kind: "addEmotion", name: joy.name, scope: { kind: "project" } }).emotions, created.emotions);
});

test("merging expressions from different characters is refused", async (t) => {
  const { library, project, mira, jun } = await fixture(t);
  const setup = library.get(project.id);
  const original = { id: "first-wave", name: "Wave", slug: "wave", prompt: "waving", outfitIds: [mira.outfits[0].id] };
  const copy = { id: "second-wave", name: "wave", slug: "wave_2", prompt: "waving, grin", outfitIds: [jun.outfits[0].id] };
  setup.emotions.push(original, copy);
  library.db.prepare("UPDATE projects SET document = ? WHERE id = ?").run(JSON.stringify(setup), project.id);

  assert.throws(() => library.edit(project.id, { kind: "mergeEmotion", id: original.id, duplicateId: copy.id, useDuplicatePrompt: false }),
    /different characters/);
  assert.equal(library.get(project.id).emotions.length, setup.emotions.length);
});

test("the library upgrade consolidates unused expression copies and retains edited copies and approved sprites", async (t) => {
  const { library, project, mira, jun } = await fixture(t);
  library.edit(project.id, { kind: "addOutfit", characterId: mira.id, name: "Academy" });
  const legacy = library.edit(project.id, { kind: "addOutfit", characterId: mira.id, name: "Festival" });
  const [, academy, festival] = legacy.characters[0].outfits;
  const original = { id: "original-wave", name: "Wave", slug: "wave", prompt: "waving, smile", outfitId: jun.outfits[0].id };
  const duplicate = { id: "duplicate-wave", name: "wave", slug: "wave_2", prompt: "wave", outfitIds: [academy.id, festival.id] };
  const edited = { id: "edited-wave", name: "Wave", slug: "wave_3", prompt: "small wave", outfitIds: [mira.outfits[0].id] };
  legacy.emotions.push(original, duplicate, edited);
  library.db.prepare("UPDATE projects SET document = ? WHERE id = ?").run(JSON.stringify(legacy), project.id);
  const selection = { characterId: jun.id, outfitId: jun.outfits[0].id, emotionId: original.id };
  const candidate = { id: "00000000-0000-0000-0000-000000000064", width: 1, height: 1, hasAlpha: true, createdAt: "",
    recipe: buildRecipe(legacy, selection, 64) };
  library.addCandidate(project.id, selection, candidate);
  library.edit(project.id, { kind: "approve", selection, candidateId: candidate.id });
  library.db.exec("PRAGMA user_version = 4");

  const reopened = new Library(library.directory);
  try {
    const migrated = reopened.get(project.id);
    const { outfitId, ...expected } = original;
    assert.deepEqual(migrated.emotions.slice(project.emotions.length), [
      { ...expected, outfitIds: [outfitId, academy.id, festival.id] }, edited,
    ]);
    assert.deepEqual(migrated.slots[slotKey(selection)], { override: "", approvedId: candidate.id, candidates: [candidate] });
    assert.equal(reopened.hasAsset(candidate.id, "sprite"), true);
  } finally { reopened.db.close(); }
});

test("merging edited duplicates shares the chosen prompt and moves all sprite assets and approvals", async (t) => {
  const { library, project, mira } = await fixture(t);
  const setup = library.edit(project.id, { kind: "addOutfit", characterId: mira.id, name: "Academy" });
  const [casual, academy] = setup.characters[0].outfits;
  const original = { id: "first-wave", name: "Wave", slug: "wave", prompt: "waving", outfitIds: [academy.id] };
  const copy = { id: "second-wave", name: "wave", slug: "wave_2", prompt: "waving, grin", negative: "closed eyes",
    outfitIds: [academy.id, casual.id] };
  setup.emotions.push(original, copy);
  library.db.prepare("UPDATE projects SET document = ? WHERE id = ?").run(JSON.stringify(setup), project.id);
  const first = { characterId: mira.id, outfitId: academy.id, emotionId: original.id };
  const overlapping = { ...first, emotionId: copy.id };
  const otherOutfit = { characterId: mira.id, outfitId: casual.id, emotionId: copy.id };
  const recipes = [first, overlapping, otherOutfit].map((selection, index) => {
    const candidate = { id: "00000000-0000-0000-0000-00000000007" + index, width: 1, height: 1, hasAlpha: true,
      createdAt: `2026-12-12T00:00:0${index}Z`, recipe: buildRecipe(setup, selection, index) };
    library.addCandidate(project.id, selection, candidate);
    library.edit(project.id, { kind: "approve", selection, candidateId: candidate.id });
    return candidate;
  });
  library.edit(project.id, { kind: "override", selection: first, prompt: "smirk" });
  library.edit(project.id, { kind: "override", selection: overlapping, prompt: "sideways glance" });

  const merged = library.edit(project.id, { kind: "mergeEmotion", id: original.id, duplicateId: copy.id, useDuplicatePrompt: true });
  assert.equal(merged.emotions.some((emotion) => emotion.id === copy.id), false);
  const shared = merged.emotions.find((emotion) => emotion.id === original.id);
  assert.deepEqual(shared, { ...original, outfitIds: copy.outfitIds, prompt: copy.prompt, negative: copy.negative });
  assert.deepEqual(merged.slots[slotKey(first)], {
    candidates: [recipes[1], recipes[0]], override: "smirk", approvedId: recipes[0].id,
  });
  const moved = { ...otherOutfit, emotionId: original.id };
  assert.deepEqual(merged.slots[slotKey(moved)], { candidates: [recipes[2]], override: "", approvedId: recipes[2].id });
  assert.equal(merged.slots[slotKey(overlapping)], undefined);
  assert.equal(merged.slots[slotKey(otherOutfit)], undefined);
  assert.match(buildRecipe(merged, moved).prompt, /waving, grin/);
  assert.ok(recipes.every((candidate) => library.hasAsset(candidate.id, "sprite")));
  const archive = await exported(t, merged, "portable", async () => png);
  assert.deepEqual(Object.keys(archive), ["mira_vale-default-wave.png", "mira_vale-academy-wave.png"]);
});

test("the expression migration adds the defaults once and carries forward in-use and custom slots", async (t) => {
  const { library, project, mira, select } = await fixture(t);
  const happy = { id: "old-happy", name: "Happy", slug: "happy", prompt: "gentle smile, lifted cheeks" };
  const thinking = { id: "old-thinking", name: "Thinking", slug: "thinking", prompt: "thoughtful expression, eyes glancing aside" };
  const custom = { id: "custom-blink", name: "Blinking", slug: "blinking", prompt: "closed eyes" };
  const legacy = { ...project, emotions: [project.emotions[0], happy, thinking, custom] };
  const selection = { ...select(mira), emotionId: happy.id };
  library.db.prepare("UPDATE projects SET document = ? WHERE id = ?").run(JSON.stringify(legacy), project.id);
  library.edit(project.id, { kind: "override", selection, prompt: "raised cheeks" });
  library.db.exec("PRAGMA user_version = 1");
  const reopened = new Library(library.directory);
  try {
    const migrated = reopened.get(project.id);
    assert.equal(migrated.emotions.length, 31);
    assert.deepEqual(migrated.emotions.slice(-2), [happy, custom]);
    assert.equal(migrated.slots[slotKey(selection)].override, "raised cheeks");
    const ready = migrated.emotions.find((emotion) => emotion.slug === "ready-to-fight");
    reopened.deleteEmotion(project.id, ready.id);
  } finally { reopened.db.close(); }
  const afterDelete = new Library(library.directory);
  try { assert.equal(afterDelete.get(project.id).emotions.some((emotion) => emotion.slug === "ready-to-fight"), false); }
  finally { afterDelete.db.close(); }
});

test("the pose prompt upgrade preserves edited expressions, overrides and candidate history", async (t) => {
  const { library, project, mira, jun, select } = await fixture(t);
  const legacy = structuredClone(project);
  const findEmotion = (pack, slug) => pack.emotions.find((emotion) => emotion.slug === slug);
  const neutral = findEmotion(legacy, "neutral");
  neutral.prompt = "relaxed expression, closed mouth";
  neutral.negative = "glasses";
  findEmotion(legacy, "joy").prompt = "one eye closed, peace sign";
  Object.assign(findEmotion(legacy, "approval"), {
    prompt: "small approving smile, slight nod, relaxed brows", outfitIds: [mira.outfits[0].id],
  });
  legacy.emotions = legacy.emotions.filter((emotion) => emotion.slug !== "ready-to-fight");
  library.db.prepare("UPDATE projects SET document = ? WHERE id = ?").run(JSON.stringify(legacy), project.id);

  const selection = select(mira);
  const historicalRecipe = buildRecipe(legacy, selection, 55);
  const candidate = {
    id: "00000000-0000-0000-0000-000000000067", createdAt: "", width: 1, height: 1, hasAlpha: true,
    recipe: historicalRecipe,
  };
  library.addCandidate(project.id, selection, candidate);
  library.edit(project.id, { kind: "approve", selection, candidateId: candidate.id });
  library.edit(project.id, { kind: "override", selection: select(jun), prompt: "arms behind back" });
  library.db.exec("PRAGMA user_version = 2");

  const reopened = new Library(library.directory);
  try {
    const migrated = reopened.get(project.id);
    assert.deepEqual(findEmotion(migrated, "neutral"), { ...neutral, prompt: project.emotions[0].prompt });
    assert.deepEqual(findEmotion(migrated, "joy"), findEmotion(legacy, "joy"));
    assert.deepEqual(findEmotion(migrated, "approval"), findEmotion(legacy, "approval"));
    assert.equal(findEmotion(migrated, "ready-to-fight"), undefined);
    assert.deepEqual(migrated.slots[slotKey(selection)], { override: "", approvedId: candidate.id, candidates: [candidate] });
    assert.match(buildRecipe(migrated, selection).prompt, /expressionless, closed mouth, arms at sides/);
    assert.match(buildRecipe(migrated, select(jun)).prompt, /solo, arms behind back, full body/);
  } finally { reopened.db.close(); }
});

test("the expressive prompts upgrade the previous tag presets and preserve older wording kept as a custom prompt", async (t) => {
  const { library, project, mira, select } = await fixture(t);
  const freshAnger = project.emotions.find((emotion) => emotion.slug === "anger");
  const oldAnger = "angry, glaring, clenched teeth, arms at sides, clenched hands";
  const customJoy = "broad genuine smile, lifted cheeks, eyes crinkled with happiness";
  library.edit(project.id, { kind: "emotion", ...freshAnger, prompt: oldAnger });
  const joy = project.emotions.find((emotion) => emotion.slug === "joy");
  library.edit(project.id, { kind: "emotion", ...joy, prompt: customJoy });
  library.db.exec("PRAGMA user_version = 3");

  const reopened = new Library(library.directory);
  try {
    const upgraded = reopened.get(project.id);
    assert.deepEqual(upgraded.emotions.find((emotion) => emotion.id === freshAnger.id), freshAnger);
    assert.equal(upgraded.emotions.find((emotion) => emotion.id === joy.id).prompt, customJoy);
    const selection = { ...select(mira), emotionId: freshAnger.id };
    const { input } = generationBody(buildRecipe(upgraded, selection), []);
    assert.match(input, /glaring, furrowed brow, shouting, open mouth/);
    assert.match(input, /pointing at viewer, clenched hand, leaning forward, legs apart, full body/);
  } finally { reopened.db.close(); }
});

test("estimated Anlas follows the model's pricing, Opus allowance and sent references", () => {
  const recipe = { settings: { ...DEFAULT_SETTINGS }, references: [], prompt: "", negative: "" };
  const paid = { opus: false, v5Available: false, usage: null };
  const opus = { opus: true, v5Available: true, usage: null };
  const exhausted = { opus: true, v5Available: false, usage: null };
  assert.equal(estimateGenerationAnlas(recipe, paid).total, 30);
  assert.equal(estimateGenerationAnlas(recipe, opus).total, 0);
  assert.equal(estimateGenerationAnlas(recipe, exhausted).total, 30);
  assert.equal(estimateGenerationAnlas(recipe, null).eligibilityUnknown, true);
  assert.equal(estimateGenerationAnlas({ ...recipe, settings: { ...recipe.settings, size: "512x768" } }, paid).total, 12);
  assert.equal(estimateGenerationAnlas({ ...recipe, settings: { ...recipe.settings, steps: 23 } }, paid).total, 26);
  assert.equal(estimateGenerationAnlas({ ...recipe, settings: { ...recipe.settings, steps: 29 } }, opus).total, 30);
  // Medium effort does not support Precise Reference, so saved references add 0 Anlas.
  const medium = { ...recipe, settings: { ...recipe.settings, model: "nai-diffusion-5-full-medium", steps: 50 },
    references: [{ type: "character" }, { type: "character" }, { type: "outfit" }] };
  assert.equal(estimateGenerationAnlas(medium, paid).total, 15);
  assert.deepEqual(estimateGenerationAnlas(medium, opus), {
    total: 0, references: 0, usesAllowance: true, eligibilityUnknown: false,
  });
  const v5Multi = { ...recipe, settings: { ...recipe.settings, model: "nai-diffusion-5-full" },
    references: [{ type: "character" }, { type: "character" }, { type: "outfit" }, { type: "outfit" }] };
  assert.deepEqual(estimateGenerationAnlas(v5Multi, opus), {
    total: 20, references: 20, usesAllowance: true, eligibilityUnknown: false,
  });
  // V4.5 is unmetered, so an exhausted V5 meter leaves it free on Opus, and it sends all character refs while dropping outfit refs.
  const v45 = { ...recipe, settings: { ...recipe.settings, model: "nai-diffusion-4-5-full" },
    references: [{ type: "character" }, { type: "character" }, { type: "outfit" }] };
  assert.deepEqual(estimateGenerationAnlas(v45, exhausted), {
    total: 10, references: 10, usesAllowance: true, eligibilityUnknown: false,
  });
  assert.equal(estimateGenerationAnlas(v45, paid).total, 30);
  assert.equal(upscaleAnlas({ width: 832, height: 1216 }), 1);
  assert.equal(upscaleAnlas({ width: 1024, height: 1536 }), 2);
  assert.equal(upscaleAnlas({ width: 1664, height: 2432 }), null);
});

test("project generation defaults apply to different sprites and stay local to that project", async (t) => {
  const { library, project, mira, jun, select } = await fixture(t);
  const firstRun = { model: "nai-diffusion-5-curated", size: "832x1216", sampler: "k_euler_ancestral",
    steps: 28, guidance: 7, seed: null, transparent: true };
  assert.deepEqual(project.settings, firstRun);
  const other = library.create("Other project");
  const settings = { ...firstRun, model: "nai-diffusion-5-full", size: "1216x832", sampler: "k_euler",
    steps: 31, guidance: 6.25, seed: 0, transparent: false };
  library.edit(project.id, { kind: "settings", settings });

  const saved = library.get(project.id);
  assert.deepEqual(saved.settings, settings);
  assert.deepEqual(library.get(other.id).settings, firstRun);
  for (const selection of [select(mira), { ...select(jun), emotionId: project.emotions[1].id }]) {
    const recipe = buildRecipe(saved, selection);
    const { model, input, parameters } = generationBody(recipe, []);
    assert.equal(model, settings.model);
    assert.deepEqual([parameters.width, parameters.height, parameters.steps, parameters.scale, parameters.sampler, parameters.seed],
      [1216, 832, 31, 6.25, "k_euler", 0]);
    assert.doesNotMatch(input, /transparent background/);
  }
});

test("bulk targets follow outfit and expression order and skip every slot with a candidate", async (t) => {
  const { library, project, mira, jun, select } = await fixture(t);
  const configured = library.edit(project.id, { kind: "addOutfit", characterId: mira.id, name: "Academy" });
  const character = configured.characters[0];
  const neutral = select(mira);
  const admiration = { ...neutral, emotionId: project.emotions[1].id };
  const amusement = { ...neutral, emotionId: project.emotions[2].id };
  const makeCandidate = (suffix) => ({ id: "00000000-0000-0000-0000-0000000000" + suffix,
    createdAt: "", width: 1, height: 1, hasAlpha: true, recipe: null });
  library.addCandidate(project.id, neutral, makeCandidate("81"));
  library.addCandidate(project.id, admiration, makeCandidate("82"));
  library.edit(project.id, { kind: "approve", selection: admiration, candidateId: makeCandidate("82").id });
  library.edit(project.id, { kind: "override", selection: amusement, prompt: "smirk" });
  library.addCandidate(project.id, select(jun), makeCandidate("83"));
  const fresh = library.get(project.id);
  const targets = emptyCharacterSlots(fresh, character);
  assert.equal(targets.length, project.emotions.length * 2 - 2);
  assert.deepEqual(targets[0], amusement);
  assert.deepEqual(targets[project.emotions.length - 2], { ...neutral, outfitId: character.outfits[1].id });
  assert.ok(targets.every((target) => target.characterId === mira.id));
  assert.match(buildRecipe(fresh, targets[0]).prompt, /smirk/);
  assert.deepEqual(emptyCharacterSlots(fresh, character, [character.outfits[1].id]), targets.slice(project.emotions.length - 2));
});

test("bulk upscaling uses one preferred original per selected slot and skips saved upscales on retry", async (t) => {
  const { library, project, mira, jun, select } = await fixture(t);
  library.edit(project.id, { kind: "addOutfit", characterId: mira.id, name: "Academy" });
  const configured = library.edit(project.id, { kind: "addOutfit", characterId: mira.id, name: "Festival" });
  const character = configured.characters[0];
  const [, academy, festival] = character.outfits;
  const baseline = select(mira);
  const academyNeutral = { ...baseline, outfitId: academy.id };
  const academySlot = (index) => ({ ...academyNeutral, emotionId: project.emotions[index].id });
  function candidate(selection, suffix, extra = {}) {
    const image = { id: "00000000-0000-0000-0000-0000000000" + suffix,
      createdAt: "", width: 832, height: 1216, hasAlpha: true, recipe: null, ...extra };
    library.addCandidate(project.id, selection, image);
    return image.id;
  }
  const approved = candidate(baseline, "10");
  library.edit(project.id, { kind: "approve", selection: baseline, candidateId: approved });
  candidate(baseline, "11", { width: 1024, height: 1536 });
  candidate(academyNeutral, "12");
  const latest = candidate(academyNeutral, "13", { width: 1024, height: 1536 });
  const alreadyUpscaled = candidate(academySlot(1), "14");
  candidate(academySlot(1), "15", { upscaledFrom: alreadyUpscaled });
  candidate(academySlot(2), "16", { width: 2048, height: 2048 });
  const approvedUpscale = candidate(academySlot(3), "17", { upscaledFrom: alreadyUpscaled });
  candidate(academySlot(3), "18");
  library.edit(project.id, { kind: "approve", selection: academySlot(3), candidateId: approvedUpscale });
  candidate({ ...baseline, outfitId: festival.id }, "19");
  candidate(select(jun), "20");

  const outfits = [academy.id, baseline.outfitId];
  const plan = () => bulkUpscaleTargets(library.get(project.id), character, outfits)
    .map(({ source, anlas }) => [source.id, anlas]);
  assert.deepEqual(plan(), [[approved, 1], [latest, 2]]);
  assert.equal(bulkUpscaleTargets(library.get(project.id), character).length, 3);
  candidate(baseline, "21", { width: 1664, height: 2432, upscaledFrom: approved });
  assert.deepEqual(plan(), [[latest, 2]]);
});

test("the upscales a bulk run saved can be approved together", async (t) => {
  const { library, project, mira, jun, select } = await fixture(t);
  const baseline = select(mira);
  const second = { ...baseline, emotionId: project.emotions[1].id };
  const third = { ...baseline, emotionId: project.emotions[2].id };
  function candidate(selection, suffix, extra = {}) {
    const image = { id: "00000000-0000-0000-0000-0000000000" + suffix,
      createdAt: "", width: 832, height: 1216, hasAlpha: true, recipe: null, ...extra };
    library.addCandidate(project.id, selection, image);
    return image.id;
  }
  const approved = candidate(baseline, "30");
  library.edit(project.id, { kind: "approve", selection: baseline, candidateId: approved });
  const original = candidate(second, "31");
  const earlier = candidate(third, "32");
  candidate(third, "33", { upscaledFrom: earlier });
  const junOriginal = candidate(select(jun), "34");
  candidate(select(jun), "35", { upscaledFrom: junOriginal });

  const sources = new Set(bulkUpscaleTargets(library.get(project.id), mira).map(({ source }) => source.id));
  assert.deepEqual([...sources].sort(), [approved, original].sort());
  const firstUpscale = candidate(baseline, "36", { upscaledFrom: approved });
  const secondUpscale = candidate(second, "37", { upscaledFrom: original });
  const results = upscaleResults(library.get(project.id), sources);
  assert.deepEqual(results.sort(), [firstUpscale, secondUpscale].sort());
  assert.deepEqual(upscaleResults(library.get(project.id), new Set()), []);

  const saved = library.edit(project.id, { kind: "approveCandidates", candidateIds: results });
  assert.equal(saved.slots[slotKey(baseline)].approvedId, firstUpscale);
  assert.equal(saved.slots[slotKey(second)].approvedId, secondUpscale);
  assert.equal(saved.slots[slotKey(third)].approvedId, undefined);
  assert.equal(saved.slots[slotKey(select(jun))].approvedId, undefined);

  assert.throws(() => library.edit(project.id, { kind: "approveCandidates", candidateIds: ["00000000-0000-0000-0000-000000000033", "missing"] }),
    /no longer available/);
  assert.equal(library.get(project.id).slots[slotKey(third)].approvedId, undefined);
  assert.equal(library.get(project.id).slots[slotKey(baseline)].approvedId, firstUpscale);
});

test("pending upscale offers drop approved and deleted candidates while keeping remaining ones", async (t) => {
  const { library, project, mira, select } = await fixture(t);
  const first = select(mira);
  const second = { ...first, emotionId: project.emotions[1].id };
  const third = { ...first, emotionId: project.emotions[2].id };
  function candidate(selection, suffix, extra = {}) {
    const image = { id: "00000000-0000-0000-0000-0000000000" + suffix,
      createdAt: "", width: 832, height: 1216, hasAlpha: true, recipe: null, ...extra };
    library.addCandidate(project.id, selection, image);
    return image.id;
  }
  const firstSource = candidate(first, "40");
  const secondSource = candidate(second, "41");
  const thirdSource = candidate(third, "42");
  const firstUpscale = candidate(first, "43", { upscaledFrom: firstSource });
  const secondUpscale = candidate(second, "44", { upscaledFrom: secondSource });
  const thirdUpscale = candidate(third, "45", { upscaledFrom: thirdSource });
  const offered = [firstUpscale, secondUpscale, thirdUpscale];

  assert.deepEqual(pendingUpscaleIds(library.get(project.id), []).sort(), []);
  assert.deepEqual(pendingUpscaleIds(library.get(project.id), [...offered, firstUpscale]).sort(), [...offered].sort());

  library.edit(project.id, { kind: "approve", selection: first, candidateId: firstUpscale });
  library.deleteCandidate(project.id, second, secondUpscale);
  const remaining = pendingUpscaleIds(library.get(project.id), offered);
  assert.deepEqual(remaining, [thirdUpscale]);

  const saved = library.edit(project.id, { kind: "approveCandidates", candidateIds: remaining });
  assert.equal(saved.slots[slotKey(first)].approvedId, firstUpscale);
  assert.equal(saved.slots[slotKey(third)].approvedId, thirdUpscale);
  assert.deepEqual(pendingUpscaleIds(saved, offered), []);
});

test("upscale sends the PNG to NovelAI's dedicated endpoint and reads its ZIP", async (t) => {
  const credential = "test-credential";
  t.mock.method(globalThis, "fetch", async (url, request) => {
    assert.equal(url, "https://image.novelai.net/ai/upscale");
    assert.equal(request.method, "POST");
    assert.equal(request.headers.Authorization, "Bearer " + credential);
    assert.deepEqual(JSON.parse(await request.body.get("request").text()), {
      image: "image", model: "nai-diffusion-5-curated", declared_blur_sigma: 0,
    });
    assert.deepEqual(Buffer.from(await request.body.get("image").arrayBuffer()), png);
    return new Response(zipSync({ "image_0.png": png }), { headers: { "Content-Type": "application/zip" } });
  });
  assert.deepEqual(Buffer.from(await upscaleImage(credential, png, new AbortController().signal)), png);
});

test("NovelAI account allowance parses Opus usage and Anlas balance across tiers", async (t) => {
  let status = 200;
  let subscription;
  t.mock.method(globalThis, "fetch", async (url, request) => {
    assert.equal(url, "https://image.novelai.net/user/subscription");
    assert.equal(request.headers.Authorization, "Bearer test-credential");
    if (status !== 200) return new Response(null, { status });
    return Response.json(subscription);
  });
  for (const [input, result] of [
    [{
      tier: 3, active: true,
      trainingStepsLeft: { fixedTrainingStepsLeft: 9600, purchasedTrainingSteps: 250 },
      usage: { percent: 63.5, purchasedPercent: 25, isNegative: false, timeUntilNextPercent: 7200 },
    }, {
      opus: true, v5Available: true,
      usage: { remainingPercent: 63.5, extraPercent: 25, refillPercentPerDay: 12 },
      anlas: { subscription: 9600, purchased: 250 },
    }],
    [{ tier: 3, active: true, usage: { percent: 132, isNegative: false, timeUntilNextPercent: 0 } },
      { opus: true, v5Available: true, usage: { remainingPercent: 132, extraPercent: 0, refillPercentPerDay: null }, anlas: null }],
    [{
      tier: 3, active: true,
      trainingStepsLeft: { fixedTrainingStepsLeft: -5, purchasedTrainingSteps: 120.9 },
      usage: { percent: -1, isNegative: true },
    }, {
      opus: true, v5Available: false,
      usage: { remainingPercent: 0, extraPercent: 0, refillPercentPerDay: null },
      anlas: { subscription: 0, purchased: 120 },
    }],
    [{
      tier: 3, active: true,
      trainingStepsLeft: { fixedTrainingStepsLeft: 10000, purchasedTrainingSteps: 0 },
      usage: { percent: "63", isNegative: false },
    }, { opus: true, v5Available: true, usage: null, anlas: { subscription: 10000, purchased: 0 } }],
    [{ tier: 3, active: true, trainingStepsLeft: { fixedTrainingStepsLeft: "100", purchasedTrainingSteps: 0 } },
      { opus: true, v5Available: null, usage: null, anlas: null }],
    [{ tier: 3, active: true, trainingStepsLeft: { fixedTrainingStepsLeft: 100 } },
      { opus: true, v5Available: null, usage: null, anlas: null }],
    [{
      tier: 3, active: false,
      trainingStepsLeft: { fixedTrainingStepsLeft: 0, purchasedTrainingSteps: 250 },
      usage: { percent: 40, isNegative: false },
    }, { opus: false, v5Available: false, usage: null, anlas: { subscription: 0, purchased: 250 } }],
    [{
      tier: 2, active: true,
      trainingStepsLeft: { fixedTrainingStepsLeft: 1000, purchasedTrainingSteps: 0 },
    }, { opus: false, v5Available: false, usage: null, anlas: { subscription: 1000, purchased: 0 } }],
    [{
      tier: 0, active: false,
      trainingStepsLeft: { fixedTrainingStepsLeft: 0, purchasedTrainingSteps: 0 },
    }, { opus: false, v5Available: false, usage: null, anlas: { subscription: 0, purchased: 0 } }],
    [{}, null],
  ]) {
    subscription = input;
    assert.deepEqual(await fetchAccountAllowance("test-credential"), result);
  }
  status = 401;
  assert.equal(await fetchAccountAllowance("test-credential"), null);
});

test("every starter expression requests a full-body sprite, transparent only where the model has alpha", async (t) => {
  const { library, project, mira, select } = await fixture(t);
  for (const model of Object.keys(MODELS)) {
    const configured = library.edit(project.id, { kind: "settings", settings: { ...project.settings, model } });
    const alpha = modelSpec(model).alpha;
    for (const emotion of configured.emotions) {
      const recipe = buildRecipe(configured, { ...select(mira), emotionId: emotion.id });
      const { input, parameters } = generationBody(recipe, []);
      assert.ok(input.startsWith(`solo, ${emotion.prompt}, full body, standing, `));
      assert.ok(input.includes("full body") && input.includes("head to toe") && input.includes("hands and feet fully in frame"));
      assert.equal(input.split(", ").filter((tag) => tag === "transparent background").length, alpha ? 1 : 0);
      assert.equal(parameters.v4_prompt.caption.base_caption, input);
      assert.equal(parameters.image_format, "png");
      assert.equal(parameters.straight_alpha, alpha ? true : undefined);
    }
  }
  const opaque = library.edit(project.id, { kind: "settings", settings: { ...project.settings, transparent: false } });
  assert.doesNotMatch(buildRecipe(opaque, select(mira)).prompt, /transparent background/);
});

test("V4.5 drops alpha and outfit references, keeps multiple character references, clamps strength and pads onto a fixed canvas", async (t) => {
  const { library, project, mira, select } = await fixture(t);
  const selection = select(mira);
  const characterReference = "00000000-0000-0000-0000-000000000003";
  const characterReference2 = "00000000-0000-0000-0000-000000000005";
  const outfitReference = "00000000-0000-0000-0000-000000000004";
  library.addReference(characterReference);
  library.addReference(characterReference2);
  library.addReference(outfitReference);
  library.edit(project.id, { kind: "character", id: mira.id, name: mira.name, slug: mira.slug, prompt: "copper hair",
    references: [
      { assetId: characterReference, name: "front.png", strength: 3, preferSameOutfit: true },
      { assetId: characterReference2, name: "side.png", strength: 0.7, preferSameOutfit: false },
    ] });
  const v5 = generationBody(buildRecipe(library.get(project.id), selection), ["front", "side"]);
  assert.deepEqual(v5.parameters.director_reference_descriptions.map((ref) => ref.caption.base_caption), ["character_mainoutfit", "character"]);
  assert.deepEqual(v5.parameters.director_reference_strength_values, [3, 0.7]);

  library.edit(project.id, { kind: "outfit", id: selection.outfitId, characterId: mira.id, name: "Default",
    slug: "default", prompt: "academy blazer", references: [{ assetId: outfitReference, name: "blazer.png", strength: 1.5 }] });
  const saved = library.get(project.id);
  const configured = library.edit(project.id, { kind: "settings", settings: { ...saved.settings, model: "nai-diffusion-4-5-full" } });
  const recipe = buildRecipe(configured, selection);
  assert.doesNotMatch(recipe.prompt, /transparent background/);
  const body = generationBody(recipe, ["front", "side"]);
  assert.equal(body.model, "nai-diffusion-4-5-full");
  assert.equal(body.parameters.params_version, 4);
  assert.equal(body.parameters.straight_alpha, undefined);
  assert.deepEqual(body.parameters.director_reference_images, ["front", "side"]);
  assert.deepEqual(body.parameters.director_reference_descriptions.map((ref) => ref.caption.base_caption), ["character", "character"]);
  assert.deepEqual(body.parameters.director_reference_strength_values, [1, 0.7]);
  assert.deepEqual(body.parameters.director_reference_secondary_strength_values, [0, 0]);
  assert.throws(() => generationBody(recipe, ["front", "side", "outfit"]), /could not be loaded/);

  assert.deepEqual(referenceFrame("nai-diffusion-4-5-full", 832, 1216),
    { kind: "pad", width: 1024, height: 1536, fit: { x: 0, y: 19, width: 1024, height: 1497 } });
  assert.deepEqual(referenceFrame("nai-diffusion-4-5-curated", 1216, 832),
    { kind: "pad", width: 1536, height: 1024, fit: { x: 19, y: 0, width: 1497, height: 1024 } });
});

test("V5 requests use the selected width and height for each preset", () => {
  for (const [size, width, height] of [
    ["832x1216", 832, 1216], ["1024x1024", 1024, 1024], ["1216x832", 1216, 832], ["512x768", 512, 768],
  ]) {
    const { parameters } = generationBody({
      settings: { ...DEFAULT_SETTINGS, size }, prompt: "full body", negative: "", references: [],
    }, []);
    assert.deepEqual([parameters.width, parameters.height], [width, height]);
  }
});

test("the upgrade replaces the original framing preset once and preserves custom recipes", async (t) => {
  const { library, project, mira, select } = await fixture(t);
  const legacyStyle = "upper body portrait, centered, front-facing, visual novel sprite";
  const changeStyle = (id, style) =>
    library.edit(id, { kind: "pack", name: library.get(id).name, style, negative: "logo", styleReference: null });
  const oldProject = changeStyle(project.id, legacyStyle);
  const custom = changeStyle(library.create("Custom").id, legacyStyle + ", ink drawing");
  const selection = select(mira);
  const historicalRecipe = buildRecipe(oldProject, selection, 55);
  library.addCandidate(project.id, selection, {
    id: "00000000-0000-0000-0000-000000000055", createdAt: new Date().toISOString(),
    width: 1, height: 1, hasAlpha: false, recipe: historicalRecipe,
  });
  library.edit(project.id, { kind: "settings", settings: { ...oldProject.settings, transparent: false } });
  library.db.exec("PRAGMA user_version = 0");

  const upgraded = new Library(library.directory);
  try {
    const saved = upgraded.get(project.id);
    assert.match(saved.style, /full body/);
    assert.equal(saved.negative, "logo");
    assert.equal(saved.settings.transparent, false);
    assert.deepEqual(saved.slots[slotKey(selection)].candidates[0].recipe, historicalRecipe);
    assert.equal(upgraded.get(custom.id).style, custom.style);
  } finally {
    upgraded.db.close();
  }

  changeStyle(project.id, legacyStyle);
  const reopened = new Library(library.directory);
  try { assert.equal(reopened.get(project.id).style, legacyStyle); }
  finally { reopened.db.close(); }
});

test("V5 recipe sends multiple character and outfit references while Medium strips all references", async (t) => {
  const { library, project, mira, select } = await fixture(t);
  const selection = select(mira);
  const characterReference = "00000000-0000-0000-0000-000000000001";
  const characterReference2 = "00000000-0000-0000-0000-000000000006";
  const outfitReference = "00000000-0000-0000-0000-000000000002";
  const outfitReference2 = "00000000-0000-0000-0000-000000000007";
  for (const id of [characterReference, characterReference2, outfitReference, outfitReference2]) library.addReference(id);
  library.edit(project.id, { kind: "character", id: mira.id, name: mira.name, slug: mira.slug, prompt: "copper hair",
    references: [
      { assetId: characterReference, name: "front.png", strength: 1, preferSameOutfit: true },
      { assetId: characterReference2, name: "back.png", strength: 2.2, preferSameOutfit: true },
    ] });
  const baseline = generationBody(buildRecipe(library.get(project.id), selection), ["front", "back"]);
  assert.deepEqual(baseline.parameters.director_reference_descriptions.map((ref) => ref.caption.base_caption),
    ["character_mainoutfit", "character_mainoutfit"]);

  // Adding outfit references without an outfit prompt still clears preferSameOutfit on every character reference.
  library.edit(project.id, { kind: "outfit", id: selection.outfitId, characterId: mira.id, name: "Default",
    slug: "default", prompt: "", references: [
      { assetId: outfitReference, name: "blazer.png", strength: 1.5 },
      { assetId: outfitReference2, name: "shoes.png", strength: 0.8 },
    ] });
  const v5Full = library.edit(project.id, { kind: "settings", settings: { ...project.settings,
    model: "nai-diffusion-5-full", seed: 61 } });
  const fullResult = generationBody(buildRecipe(v5Full, selection), ["front", "back", "blazer", "shoes"]);
  assert.deepEqual(fullResult.parameters.director_reference_images, ["front", "back", "blazer", "shoes"]);
  assert.deepEqual(fullResult.parameters.director_reference_strength_values, [1, 2.2, 1.5, 0.8]);
  assert.deepEqual(fullResult.parameters.director_reference_secondary_strength_values, [0, 0, 0, 0]);
  assert.deepEqual(fullResult.parameters.director_reference_information_extracted, [1, 1, 1, 1]);
  assert.deepEqual(fullResult.parameters.director_reference_descriptions.map((ref) => ref.caption.base_caption),
    ["character", "character", "costume", "costume"]);

  library.edit(project.id, { kind: "outfit", id: selection.outfitId, characterId: mira.id, name: "Default",
    slug: "default", prompt: "academy blazer", references: [
      { assetId: outfitReference, name: "blazer.png", strength: 1.5 },
      { assetId: outfitReference2, name: "shoes.png", strength: 0.8 },
    ] });
  library.edit(project.id, { kind: "override", selection, prompt: "furrowed brows" });
  library.edit(project.id, { kind: "settings", settings: { ...project.settings,
    model: "nai-diffusion-5-full-medium", steps: 40, sampler: "k_euler", seed: 61 } });
  const recipe = buildRecipe(library.get(project.id), selection);
  const result = generationBody(recipe, []);
  assert.match(result.input, /copper hair, academy blazer, furrowed brows/);
  assert.match(result.input, /transparent background/);
  assert.equal(result.parameters.v4_prompt.caption.base_caption, result.input);
  assert.equal(result.parameters.steps, 14);
  assert.equal(result.parameters.sampler, "k_euler_ancestral");
  assert.equal(result.parameters.seed, 61);
  assert.equal(result.parameters.n_samples, 1);
  assert.equal(result.parameters.director_reference_images, undefined);
  assert.equal(result.parameters.director_reference_descriptions, undefined);
  assert.equal(result.parameters.director_reference_strength_values, undefined);
  assert.equal(result.parameters.director_reference_secondary_strength_values, undefined);
  assert.equal(result.parameters.director_reference_information_extracted, undefined);
  assert.throws(() => generationBody(recipe, ["front"]), /could not be loaded/);
  assert.deepEqual(referenceFrame("nai-diffusion-5-curated", 832, 1216),
    { kind: "crop", width: 832, height: 1216, crop: { x: 0, y: 0, width: 832, height: 1216 } });
  assert.deepEqual(referenceFrame("nai-diffusion-5-curated", 1, 1536),
    { kind: "crop", width: 256, height: 4096, crop: { x: 0, y: 760, width: 1, height: 16 } });
  assert.deepEqual(Buffer.from(firstPng(zipSync({ "image_0.png": png }))), png);
  assert.throws(() => firstPng(zipSync({ "one.png": png, "two.png": png })), /unexpected/);
});

test("the reference migration converts single character and outfit references to arrays", async (t) => {
  const { library, project, mira, jun } = await fixture(t);
  const charRef = { assetId: "00000000-0000-0000-0000-0000000000a1", name: "mira.png", strength: 1.5, preferSameOutfit: true };
  const outfitRef = { assetId: "00000000-0000-0000-0000-0000000000a2", name: "uniform.png", strength: 0.9 };
  const legacy = structuredClone(project);
  delete legacy.characters[0].references;
  legacy.characters[0].reference = charRef;
  delete legacy.characters[0].outfits[0].references;
  legacy.characters[0].outfits[0].reference = outfitRef;
  delete legacy.characters[1].references;
  legacy.characters[1].reference = null;
  delete legacy.characters[1].outfits[0].references;
  legacy.characters[1].outfits[0].reference = null;
  library.db.prepare("UPDATE projects SET document = ? WHERE id = ?").run(JSON.stringify(legacy), project.id);
  library.db.exec("PRAGMA user_version = 5");

  const reopened = new Library(library.directory);
  try {
    assert.equal(reopened.db.prepare("PRAGMA user_version").get().user_version, 6);
    const migrated = reopened.get(project.id);
    const [miraMigrated, junMigrated] = migrated.characters;
    assert.deepEqual(miraMigrated.references, [charRef]);
    assert.equal("reference" in miraMigrated, false);
    assert.deepEqual(miraMigrated.outfits[0].references, [outfitRef]);
    assert.equal("reference" in miraMigrated.outfits[0], false);
    assert.deepEqual(junMigrated.references, []);
    assert.equal("reference" in junMigrated, false);
    assert.deepEqual(junMigrated.outfits[0].references, []);
    assert.equal("reference" in junMigrated.outfits[0], false);
    assert.equal(miraMigrated.id, mira.id);
    assert.equal(junMigrated.id, jun.id);
  } finally { reopened.db.close(); }
});

test("negative prompts combine for the selected slot and keep Medium’s preset", async (t) => {
  const { library, project, mira, jun, select } = await fixture(t);
  const neutral = project.emotions[0];
  const selection = select(mira);
  assert.equal(buildRecipe(project, selection).negative, project.negative);

  library.edit(project.id, { kind: "addOutfit", characterId: mira.id, name: "Academy" });
  const configured = library.get(project.id);
  const academy = configured.characters[0].outfits[1];
  const characterEdit = { kind: "character", id: mira.id, name: mira.name, slug: mira.slug, prompt: "copper hair", references: [] };
  library.edit(project.id, { ...characterEdit, negative: "  black hair, " });
  library.edit(project.id, { ...characterEdit, name: "Mira", prompt: "short copper hair" });
  library.edit(project.id, { kind: "outfit", characterId: mira.id, ...academy, negative: ", leather jacket" });
  library.edit(project.id, { kind: "emotion", ...neutral, negative: "2::open mouth::" });
  const saved = library.get(project.id);
  const academySelection = { ...selection, outfitId: academy.id };
  const packNegative = saved.negative;
  assert.equal(buildRecipe(saved, selection).negative, `${packNegative}, black hair, 2::open mouth::`);
  assert.equal(buildRecipe(saved, select(jun)).negative, `${packNegative}, 2::open mouth::`);
  const combined = `${packNegative}, black hair, leather jacket, 2::open mouth::`;
  for (const model of ["nai-diffusion-5-curated", "nai-diffusion-5-full"]) {
    const recipe = buildRecipe({ ...saved, settings: { ...saved.settings, model } }, academySelection);
    assert.equal(recipe.negative, combined);
    const { parameters } = generationBody(recipe, []);
    assert.equal(parameters.negative_prompt, combined);
    assert.equal(parameters.v4_negative_prompt.caption.base_caption, combined);
  }

  const medium = buildRecipe({ ...saved, settings: { ...saved.settings, model: "nai-diffusion-5-full-medium" } }, academySelection);
  assert.equal(medium.negative, "");
  assert.match(generationBody(medium, []).parameters.negative_prompt, /^lowres, artistic error/);
  const cleared = library.edit(project.id, { kind: "emotion", ...neutral, negative: "  " });
  assert.equal(buildRecipe(cleared, academySelection).negative, `${packNegative}, black hair, leather jacket`);
});

test("approval survives rerolls and exports only approved PNGs with Lumiverse mappings", async (t) => {
  const { library, project, mira, jun, select } = await fixture(t);
  const makeCandidate = (id) => ({ id, createdAt: new Date().toISOString(), width: 1, height: 1, hasAlpha: true, recipe: null });
  const [approved, reroll, other] = ["11", "12", "13"].map((end) =>
    makeCandidate("00000000-0000-0000-0000-0000000000" + end));
  library.addCandidate(project.id, select(mira), approved);
  library.edit(project.id, { kind: "approve", selection: select(mira), candidateId: approved.id });
  library.addCandidate(project.id, select(mira), reroll);
  library.addCandidate(project.id, select(jun), other);
  library.edit(project.id, { kind: "approve", selection: select(jun), candidateId: other.id });
  const updated = library.get(project.id);
  assert.equal(updated.slots[slotKey(select(mira))].approvedId, approved.id);
  const loaded = [];
  const read = async (id) => { loaded.push(id); return png; };
  const portable = await exported(t, updated, "portable", read);
  assert.deepEqual(Object.keys(portable), ["mira_vale-default-neutral.png", "jun_park-default-neutral.png"]);
  assert.deepEqual(loaded, [approved.id, other.id]);
  const group = await exported(t, updated, "group", read, { characterId: jun.id });
  assert.deepEqual(Object.keys(group), ["jun_park-default-neutral.png"]);
  const base = zipSync({
    "card.json": strToU8(JSON.stringify({ spec: "chara_card_v3", spec_version: "3.0", data: { name: "Glass Harbor" } })),
    "assets/icon/portrait.png": png,
    "lumiverse_modules.json": strToU8(JSON.stringify({ version: 1, alternate_fields: [{ id: "old" }],
      expression_groups: { groups: { Narrator: { neutral: "assets/icon/portrait.png" } } } })),
  });
  const baseDirectory = await mkdtemp(join(tmpdir(), "expression-factory-base-"));
  t.after(() => rm(baseDirectory, { recursive: true, force: true }));
  const basePath = join(baseDirectory, "base.charx");
  await writeFile(basePath, base);
  const charx = await exported(t, updated, "charx", read, { basePath });
  const modules = JSON.parse(strFromU8(charx["lumiverse_modules.json"]));
  assert.deepEqual(modules.alternate_fields, [{ id: "old" }]);
  assert.deepEqual(modules.expression_groups.groups, {
    Narrator: { neutral: "assets/icon/portrait.png" },
    "Mira Vale": { "default-neutral": "assets/expression-factory/mira_vale-default-neutral.png" },
    "Jun Park": { "default-neutral": "assets/expression-factory/jun_park-default-neutral.png" },
  });
  assert.ok(charx["card.json"] && charx["assets/icon/portrait.png"]);
});

test("a sprite that fails to load leaves no export file behind", async (t) => {
  const { library, project, mira, select } = await fixture(t);
  const candidate = { id: "00000000-0000-0000-0000-000000000070", createdAt: "", width: 1, height: 1, hasAlpha: true, recipe: null };
  library.addCandidate(project.id, select(mira), candidate);
  const approved = library.edit(project.id, { kind: "approve", selection: select(mira), candidateId: candidate.id });
  const directory = await mkdtemp(join(tmpdir(), "expression-factory-export-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "pack.zip");
  await assert.rejects(writeArchive(path, approved, "portable", async () => { throw new Error("sprite unreadable"); }), /sprite unreadable/);
  assert.deepEqual(await readdir(directory), []);
});

test("an updated CHARX copies untouched entries verbatim and replaces a sprite path in place", async (t) => {
  const { library, project, mira, select } = await fixture(t);
  const candidate = { id: "00000000-0000-0000-0000-000000000080", createdAt: "", width: 1, height: 1, hasAlpha: true, recipe: null };
  library.addCandidate(project.id, select(mira), candidate);
  const approved = library.edit(project.id, { kind: "approve", selection: select(mira), candidateId: candidate.id });
  const sprite = Buffer.concat([png, Buffer.alloc(4096, 1)]);
  const story = strToU8("story ".repeat(20_000));
  const base = zipSync({
    "card.json": strToU8(JSON.stringify({ spec: "chara_card_v3", spec_version: "3.0", data: { name: "Glass Harbor" } })),
    "assets/expression-factory/mira_vale-default-neutral.png": png,
    "assets/story.txt": story,
    "lumiverse_modules.json": strToU8(JSON.stringify({ version: 1 })),
  });
  const baseDirectory = await mkdtemp(join(tmpdir(), "expression-factory-base-"));
  t.after(() => rm(baseDirectory, { recursive: true, force: true }));
  const basePath = join(baseDirectory, "base.charx");
  await writeFile(basePath, base);
  const charx = await exported(t, approved, "charx", async () => sprite, { basePath });
  assert.deepEqual(Object.keys(charx), [
    "card.json", "assets/expression-factory/mira_vale-default-neutral.png", "assets/story.txt", "lumiverse_modules.json",
  ]);
  assert.deepEqual(Buffer.from(charx["assets/expression-factory/mira_vale-default-neutral.png"]), sprite);
  assert.deepEqual(Buffer.from(charx["assets/story.txt"]), Buffer.from(story));
});

test("a base CHARX with an unsafe archive path is rejected", async (t) => {
  const { library, project, mira, select } = await fixture(t);
  const candidate = { id: "00000000-0000-0000-0000-000000000082", createdAt: "", width: 1, height: 1, hasAlpha: true, recipe: null };
  library.addCandidate(project.id, select(mira), candidate);
  const approved = library.edit(project.id, { kind: "approve", selection: select(mira), candidateId: candidate.id });
  const baseDirectory = await mkdtemp(join(tmpdir(), "expression-factory-base-"));
  t.after(() => rm(baseDirectory, { recursive: true, force: true }));
  const basePath = join(baseDirectory, "base.charx");
  await writeFile(basePath, zipSync({
    "card.json": strToU8(JSON.stringify({ spec: "chara_card_v3", spec_version: "3.0", data: { name: "Glass Harbor" } })),
    "../escape.png": png,
  }));
  await assert.rejects(exported(t, approved, "charx", async () => png, { basePath }), /invalid archive path/);
});

test("export progress counts every entry and a cancelled export leaves no file behind", async (t) => {
  const { library, project, mira, select } = await fixture(t);
  const candidate = { id: "00000000-0000-0000-0000-000000000081", createdAt: "", width: 1, height: 1, hasAlpha: true, recipe: null };
  library.addCandidate(project.id, select(mira), candidate);
  const approved = library.edit(project.id, { kind: "approve", selection: select(mira), candidateId: candidate.id });
  const directory = await mkdtemp(join(tmpdir(), "expression-factory-export-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const updates = [];
  await writeArchive(join(directory, "pack.zip"), approved, "portable", async () => png, { onProgress: (progress) => updates.push(progress) });
  assert.equal(updates.length, 1);
  assert.deepEqual({ ...updates[0], bytes: 0 }, { completed: 1, total: 1, bytes: 0 });
  assert.ok(updates[0].bytes > png.length);

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(writeArchive(join(directory, "cancelled.zip"), approved, "portable", async () => png,
    { signal: controller.signal }), /Export cancelled/);
  assert.deepEqual(await readdir(directory), ["pack.zip"]);
});

test("bulk approval picks the newest candidate only in slots awaiting approval for the selected character", async (t) => {
  const { library, project, mira, jun, select } = await fixture(t);
  const configured = library.edit(project.id, { kind: "addOutfit", characterId: mira.id, name: "Academy" });
  const baseline = select(mira);
  const academy = { ...baseline, outfitId: configured.characters[0].outfits[1].id };
  const empty = { ...baseline, emotionId: project.emotions[1].id };
  const other = select(jun);
  const [approved, reroll, older, newest, unrelated] =
    ["51", "52", "53", "54", "55"].map((suffix) => "00000000-0000-0000-0000-0000000000" + suffix);
  for (const [selection, id] of [[baseline, approved], [baseline, reroll], [academy, older], [academy, newest], [other, unrelated]]) {
    library.addCandidate(project.id, selection, { id, createdAt: "", width: 1, height: 1, hasAlpha: true, recipe: null });
  }
  library.edit(project.id, { kind: "approve", selection: baseline, candidateId: approved });
  library.edit(project.id, { kind: "override", selection: empty, prompt: "small smile" });
  const before = library.get(project.id);

  assert.throws(() => library.edit(project.id, { kind: "approveAllCandidates", characterId: "unknown" }), /no longer in the project/);
  const action = { kind: "approveAllCandidates", characterId: mira.id };
  const updated = library.edit(project.id, action);
  assert.deepEqual(updated.slots, {
    ...before.slots,
    [slotKey(academy)]: { ...before.slots[slotKey(academy)], approvedId: newest },
  });
  assert.deepEqual(library.get(project.id), updated);
  assert.deepEqual(library.edit(project.id, action), updated);

  const loaded = [];
  const archive = await exported(t, updated, "portable", async (id) => { loaded.push(id); return png; });
  assert.deepEqual(Object.keys(archive), ["mira_vale-default-neutral.png", "mira_vale-academy-neutral.png"]);
  assert.deepEqual(loaded, [approved, newest]);
});

test("deleting candidates removes their asset files and clears only their own approvals", async (t) => {
  const { library, project, mira, jun, select } = await fixture(t);
  const selection = select(mira);
  const approved = "00000000-0000-0000-0000-000000000041";
  const alternate = "00000000-0000-0000-0000-000000000042";
  for (const id of [approved, alternate]) {
    library.addCandidate(project.id, selection, {
      id, createdAt: new Date().toISOString(), width: 1, height: 1, hasAlpha: true, recipe: null,
    });
    await writeFile(library.assetPath(id), png);
    await writeFile(library.assetPath(id, true), png);
  }
  library.edit(project.id, { kind: "override", selection, prompt: "gentle smile" });
  library.edit(project.id, { kind: "approve", selection, candidateId: approved });

  assert.throws(() => library.deleteCandidate(project.id, select(jun), alternate), /no longer available/);
  const remaining = library.deleteCandidate(project.id, selection, alternate).slots[slotKey(selection)];
  assert.equal(remaining.approvedId, approved);
  assert.deepEqual(remaining.candidates.map((candidate) => candidate.id), [approved]);
  assert.equal(library.hasAsset(alternate), false);

  const reopened = new Library(library.directory);
  try { await reopened.purgeDeletedSprites(); }
  finally { reopened.db.close(); }
  for (const thumbnail of [false, true]) {
    await assert.rejects(readFile(library.assetPath(alternate, thumbnail)), { code: "ENOENT" });
    assert.deepEqual(await readFile(library.assetPath(approved, thumbnail)), png);
  }

  const emptied = library.deleteCandidate(project.id, selection, approved);
  assert.deepEqual(emptied.slots[slotKey(selection)], { override: "gentle smile", candidates: [] });
  await library.purgeDeletedSprites(approved);
  await assert.rejects(readFile(library.assetPath(approved)), { code: "ENOENT" });
  await assert.rejects(exported(t, emptied, "portable", async () => png), /Approve at least one sprite/);
});

test("bulk candidate deletion clears the selected outfits and can still clear every outfit", async (t) => {
  const { library, project, mira, jun, select } = await fixture(t);
  const referenceId = "00000000-0000-0000-0000-000000000090";
  library.addReference(referenceId);
  library.edit(project.id, { kind: "character", id: mira.id, name: mira.name, slug: mira.slug, prompt: "copper hair",
    references: [{ assetId: referenceId, name: "reference.png", strength: 1 }] });
  library.edit(project.id, { kind: "addOutfit", characterId: mira.id, name: "Academy" });
  const configured = library.edit(project.id, { kind: "addOutfit", characterId: mira.id, name: "Festival" });
  const baseline = select(mira);
  const academy = { ...baseline, outfitId: configured.characters[0].outfits[1].id };
  const festival = { ...baseline, outfitId: configured.characters[0].outfits[2].id };
  const other = select(jun);
  const [approved, alternate, upscaled, unrelated, untouched] =
    ["91", "92", "93", "94", "95"].map((suffix) => "00000000-0000-0000-0000-0000000000" + suffix);
  for (const [selection, id] of [[baseline, approved], [baseline, upscaled], [academy, alternate], [other, unrelated], [festival, untouched]]) {
    library.addCandidate(project.id, selection, {
      id, width: 1, height: 1, hasAlpha: true, recipe: null, createdAt: "",
      ...(id === upscaled ? { upscaledFrom: approved } : {}),
    });
    await writeFile(library.assetPath(id), png);
    await writeFile(library.assetPath(id, true), png);
  }
  library.edit(project.id, { kind: "approve", selection: baseline, candidateId: approved });
  library.edit(project.id, { kind: "approve", selection: academy, candidateId: alternate });
  library.edit(project.id, { kind: "approve", selection: other, candidateId: unrelated });
  library.edit(project.id, { kind: "approve", selection: festival, candidateId: untouched });
  library.edit(project.id, { kind: "override", selection: baseline, prompt: "small smile" });
  const before = library.get(project.id);

  assert.throws(() => library.clearCandidates(project.id, "unknown"), /no longer in the project/);
  assert.throws(() => library.clearCandidates(project.id, mira.id, [baseline.outfitId, other.outfitId]), /Choose outfits for this character/);
  assert.deepEqual(library.get(project.id), before);
  const outfits = [academy.outfitId, baseline.outfitId];
  const scoped = library.clearCandidates(project.id, mira.id, outfits);
  assert.deepEqual(scoped.characters, before.characters);
  assert.deepEqual(scoped.emotions, before.emotions);
  assert.deepEqual(scoped.slots[slotKey(baseline)], { override: "small smile", candidates: [] });
  assert.equal(scoped.slots[slotKey(academy)], undefined);
  assert.deepEqual(scoped.slots[slotKey(festival)], before.slots[slotKey(festival)]);
  assert.deepEqual(scoped.slots[slotKey(other)], before.slots[slotKey(other)]);
  assert.deepEqual(library.clearCandidates(project.id, mira.id, outfits), scoped);

  await library.purgeDeletedSprites();
  for (const id of [approved, alternate, upscaled]) {
    assert.equal(library.hasAsset(id), false);
    await assert.rejects(readFile(library.assetPath(id)), { code: "ENOENT" });
    await assert.rejects(readFile(library.assetPath(id, true)), { code: "ENOENT" });
  }
  const scopedArchive = await exported(t, scoped, "portable", (id) => readFile(library.assetPath(id)));
  assert.deepEqual(Object.keys(scopedArchive), ["mira_vale-festival-neutral.png", "jun_park-default-neutral.png"]);

  const cleared = library.clearCandidates(project.id, mira.id, []);
  assert.equal(cleared.slots[slotKey(festival)], undefined);
  assert.deepEqual(library.clearCandidates(project.id, mira.id), cleared);
  await library.purgeDeletedSprites();
  assert.equal(library.hasAsset(untouched), false);
  await assert.rejects(readFile(library.assetPath(untouched)), { code: "ENOENT" });
  assert.equal(library.hasAsset(referenceId, "reference"), true);
  const archive = await exported(t, cleared, "portable", (id) => readFile(library.assetPath(id)));
  assert.deepEqual(Object.keys(archive), ["jun_park-default-neutral.png"]);
});

test("deleting a default expression removes its slots across the cast and keeps other exports", async (t) => {
  const { library, project, mira, jun, select } = await fixture(t);
  const targets = [select(mira), select(jun), { ...select(jun), emotionId: project.emotions[1].id }];
  const ids = ["71", "72", "73"].map((suffix) => "00000000-0000-0000-0000-0000000000" + suffix);
  for (const [index, selection] of targets.entries()) {
    const id = ids[index];
    library.addCandidate(project.id, selection, { id, createdAt: "", width: 1, height: 1, hasAlpha: true, recipe: null });
    library.edit(project.id, { kind: "approve", selection, candidateId: id });
    await writeFile(library.assetPath(id), png);
    await writeFile(library.assetPath(id, true), png);
  }
  const updated = library.deleteEmotion(project.id, targets[0].emotionId);
  assert.equal(updated.emotions.length, 28);
  assert.deepEqual(Object.keys(updated.slots), [slotKey(targets[2])]);
  await library.purgeDeletedSprites();
  for (const id of ids.slice(0, 2)) {
    assert.equal(library.hasAsset(id), false);
    await assert.rejects(readFile(library.assetPath(id)), { code: "ENOENT" });
    await assert.rejects(readFile(library.assetPath(id, true)), { code: "ENOENT" });
  }
  const archive = await exported(t, updated, "portable", (id) => readFile(library.assetPath(id)));
  assert.deepEqual(Object.keys(archive), ["jun_park-default-admiration.png"]);
});
