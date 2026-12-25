import { useState } from "react";
import { SAMPLERS, dimensionsForSize, modelSpec, type Settings } from "../shared/models.js";
import {
  assetURL, buildRecipe, findSelection, spriteName,
  type AccountAllowance, type Candidate, type DesktopAPI, type Edit, type Named, type Project, type Reference, type Selection,
} from "../shared/project.js";
import { estimateGenerationAnlas, UPSCALE_FACTOR, upscaleAnlas, MAX_UPSCALE_PIXELS } from "../shared/anlas.js";
import { messageFor } from "./dialogs.js";

export const PANELS = ["Sprite", "Character", "Outfit", "Emotion", "Pack"] as const;
export type Panel = typeof PANELS[number];

type Update = (edit: Edit) => Promise<Project>;

async function pickReference(api: DesktopAPI, file?: File) {
  if (file && file.size > 28 * 1024 * 1024) throw new Error("Choose a reference under 28 MB.");
  return file
    ? api.dropReference(new Uint8Array(await file.arrayBuffer()), file.name)
    : api.attachReference();
}

export function ReferenceField({ api, label, reference, onChange, model, character = false }: {
  api: DesktopAPI; label: string; reference: Reference | null; onChange: (ref: Reference | null) => void;
  model: Settings["model"]; character?: boolean;
}) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const spec = modelSpec(model);
  const caps = spec.references;
  const maxStrength = caps?.maxStrength ?? 5;
  async function choose(file?: File) {
    setBusy(true);
    setError("");
    try {
      const selected = await pickReference(api, file);
      if (selected) onChange(selected);
    } catch (error) { setError(messageFor(error)); }
    finally { setBusy(false); }
  }
  return <div className="ref-field" onDragOver={(event) => {
    if (event.dataTransfer.types.includes("Files")) event.preventDefault();
  }} onDrop={(event) => {
    event.preventDefault();
    if (!busy && event.dataTransfer.files[0]) void choose(event.dataTransfer.files[0]);
  }}>
    <b>{label}</b>
    {reference && <div className="ref-row">
      <img src={assetURL(reference.assetId, true)} alt="" />
      <span title={reference.name}>{reference.name}</span>
    </div>}
    {reference && <label>Strength <input type="number" min={0} max={maxStrength} step={0.1} value={reference.strength}
      onChange={(event) => onChange({ ...reference, strength: Number(event.target.value) })} /></label>}
    {reference && caps && reference.strength > caps.maxStrength && <p className="muted">
      {spec.label} caps strength at {caps.maxStrength}.</p>}
    {reference && character && caps?.preferSameOutfit && <label className="checkbox"><input type="checkbox" checked={!!reference.preferSameOutfit}
      onChange={(event) => onChange({ ...reference, preferSameOutfit: event.target.checked })} /> Prefer same outfit</label>}
    <div className="button-row">
      <button type="button" disabled={busy} onClick={() => void choose()}>
        {reference ? "Replace…" : "Choose image…"}
      </button>
      {reference && <button type="button" className="quiet" onClick={() => onChange(null)}>Remove</button>}
    </div>
    {!reference && <p className="muted">Or drop a PNG or JPEG here</p>}
    {!caps && <p className="muted">{spec.label} ignores Precise References. This applies to the other models.</p>}
    {error && <p role="alert" className="form-error">{error}</p>}
  </div>;
}

export function ReferenceListField({ api, label, references, onChange, model, character = false }: {
  api: DesktopAPI; label: string; references: Reference[]; onChange: (refs: Reference[]) => void;
  model: Settings["model"]; character?: boolean;
}) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const spec = modelSpec(model);
  const caps = spec.references;
  const maxStrength = caps?.maxStrength ?? 5;
  async function choose(files?: File[]) {
    setBusy(true);
    setError("");
    try {
      const added: Reference[] = [];
      if (files?.length) {
        for (const file of files) {
          const selected = await pickReference(api, file);
          if (selected) added.push(selected);
        }
      } else {
        const selected = await pickReference(api);
        if (selected) added.push(selected);
      }
      if (added.length) onChange([...references, ...added]);
    } catch (error) { setError(messageFor(error)); }
    finally { setBusy(false); }
  }
  function updateAt(index: number, patch: Partial<Reference>) {
    onChange(references.map((item, i) => i === index ? { ...item, ...patch } : item));
  }
  return <div className="ref-field" onDragOver={(event) => {
    if (event.dataTransfer.types.includes("Files")) event.preventDefault();
  }} onDrop={(event) => {
    event.preventDefault();
    const files = Array.from(event.dataTransfer.files);
    if (!busy && files.length) void choose(files);
  }}>
    <b>{label}</b>
    {references.map((reference, index) => <div className="ref-item" key={reference.assetId + "-" + index}>
      <div className="ref-row">
        <img src={assetURL(reference.assetId, true)} alt="" />
        <span title={reference.name}>{reference.name}</span>
      </div>
      <label>Strength <input type="number" min={0} max={maxStrength} step={0.1} value={reference.strength}
        onChange={(event) => updateAt(index, { strength: Number(event.target.value) })} /></label>
      {caps && reference.strength > caps.maxStrength && <p className="muted">
        {spec.label} caps strength at {caps.maxStrength}.</p>}
      {character && caps?.preferSameOutfit && <label className="checkbox"><input type="checkbox" checked={!!reference.preferSameOutfit}
        onChange={(event) => updateAt(index, { preferSameOutfit: event.target.checked })} /> Prefer same outfit</label>}
      <div className="button-row">
        <button type="button" className="quiet" onClick={() => onChange(references.filter((_, i) => i !== index))}>Remove</button>
      </div>
    </div>)}
    <div className="button-row">
      <button type="button" disabled={busy} onClick={() => void choose()}>
        {references.length ? "Add image…" : "Choose image…"}
      </button>
    </div>
    {!references.length && <p className="muted">Or drop PNG or JPEG files here</p>}
    {!caps && <p className="muted">{spec.label} ignores Precise References. These apply to the other models.</p>}
    {error && <p role="alert" className="form-error">{error}</p>}
  </div>;
}

export function IdentityForm({ item, panel, update, api, characterId, model, expressionScope, deleteAction, mergeAction }: {
  item: Named & { prompt: string; negative?: string; references?: Reference[] }; panel: "Character" | "Outfit" | "Emotion";
  update: Update; api: DesktopAPI; characterId: string; model: Settings["model"];
  expressionScope?: string;
  deleteAction?: { label: string; run: () => void; disabled: boolean };
  mergeAction?: { run: () => void; disabled: boolean };
}) {
  const [name, setName] = useState(item.name);
  const [slug, setSlug] = useState(item.slug);
  const [prompt, setPrompt] = useState(item.prompt);
  const [negative, setNegative] = useState(item.negative ?? "");
  const [references, setReferences] = useState<Reference[]>(item.references ?? []);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const kind = panel === "Character" ? "character" : panel === "Outfit" ? "outfit" : "emotion";
  const spec = modelSpec(model);
  const changed = name !== item.name || slug !== item.slug || prompt !== item.prompt ||
    negative !== (item.negative ?? "") ||
    JSON.stringify(references) !== JSON.stringify(item.references ?? []);
  return <form className="form-stack" onSubmit={async (event) => {
    event.preventDefault();
    setError("");
    try {
      const fields = { id: item.id, name, slug, prompt, negative };
      const saved: Project = kind === "character"
        ? await update({ kind, ...fields, references })
        : kind === "outfit"
          ? await update({ kind, ...fields, characterId, references })
          : await update({ kind, ...fields });
      const character = saved.characters.find((entry) => entry.id === characterId);
      const outfit = character?.outfits.find((entry) => entry.id === item.id);
      const updated = kind === "character" ? character : kind === "outfit" ? outfit
        : saved.emotions.find((entry) => entry.id === item.id);
      if (updated) {
        setName(updated.name);
        setSlug(updated.slug);
        setPrompt(updated.prompt);
        setNegative(updated.negative ?? "");
        setReferences((kind === "character" ? character?.references : kind === "outfit" ? outfit?.references : []) ?? []);
      }
      setNotice("Saved");
    } catch (error) { setError(messageFor(error)); }
  }}>
    <h3>{panel} settings</h3>
    {expressionScope && <p className="muted">Shared prompt for {expressionScope}.</p>}
    <label>Name<input required value={name} maxLength={90} onChange={(event) => setName(event.target.value)} /></label>
    <label>Filename component<input required value={slug} maxLength={60}
      pattern={panel === "Emotion" ? "[a-z0-9]+((_|-)[a-z0-9]+)*" : "[a-z0-9]+(_[a-z0-9]+)*"}
      spellCheck={false} className="mono" onChange={(event) => setSlug(event.target.value)} /></label>
    <label>{panel === "Character" ? "Identity prompt" : panel === "Outfit" ? "Outfit prompt (optional)" : "Expression prompt"}
      <textarea value={prompt} rows={4} maxLength={8000} onChange={(event) => setPrompt(event.target.value)}
        placeholder={panel === "Character" ? "Hair, face, distinctive features, character tag…" : undefined} />
    </label>
    <label>Negative prompt (optional)
      <textarea rows={3} maxLength={8000} value={negative} aria-describedby={spec.fixedNegative ? "negative-prompt-model" : undefined}
        onChange={(event) => setNegative(event.target.value)} />
    </label>
    {spec.fixedNegative && <p className="muted" id="negative-prompt-model">{spec.label} uses a fixed preset. This field applies to the other models.</p>}
    {panel === "Character" && <ReferenceListField api={api} label="Character References" references={references}
      onChange={setReferences} model={model} character />}
    {panel === "Outfit" && (spec.references?.outfit
      ? <ReferenceListField api={api} label="Outfit References" references={references} onChange={setReferences} model={model} />
      : <p className="muted">{spec.references ? spec.label + " has no Outfit Reference." : spec.label + " ignores Precise References."}
        {references.length ? " " + references.length + " saved for V5." : ""} The outfit prompt still applies.</p>)}
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="button-row"><button className="primary" disabled={!changed}>Save {panel.toLowerCase()}</button>
      {!changed && <span className="muted" role="status">{notice}</span>}</div>
    {deleteAction && <div className="button-row candidate-actions">
      {mergeAction && <button type="button" className="quiet" disabled={changed || mergeAction.disabled} onClick={mergeAction.run}>
        Merge duplicate…
      </button>}
      <button type="button" className="quiet danger-action" disabled={deleteAction.disabled} onClick={deleteAction.run}>
        {deleteAction.label}
      </button>
    </div>}
  </form>;
}

export function PackForm({ project, api, update }: { project: Project; api: DesktopAPI; update: Update }) {
  const [name, setName] = useState(project.name);
  const [style, setStyle] = useState(project.style);
  const [negative, setNegative] = useState(project.negative);
  const [reference, setReference] = useState(project.styleReference);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const changed = name !== project.name || style !== project.style || negative !== project.negative ||
    JSON.stringify(reference) !== JSON.stringify(project.styleReference);
  return <form className="form-stack" onSubmit={async (event) => {
    event.preventDefault();
    setError("");
    try {
      const saved = await update({ kind: "pack", name, style, negative, styleReference: reference });
      setName(saved.name);
      setStyle(saved.style);
      setNegative(saved.negative);
      setReference(saved.styleReference);
      setNotice("Saved");
    }
    catch (error) { setError(messageFor(error)); }
  }}>
    <h3>Pack settings</h3>
    <label>Name<input required value={name} maxLength={90} onChange={(event) => setName(event.target.value)} /></label>
    <label>Shared style and framing<textarea rows={4} maxLength={8000} value={style}
      onChange={(event) => setStyle(event.target.value)} /></label>
    <label>Undesired Content<textarea rows={3} maxLength={8000} value={negative}
      onChange={(event) => setNegative(event.target.value)} /></label>
    <ReferenceField api={api} label="Style Reference" reference={reference} onChange={setReference} model={project.settings.model} />
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="button-row"><button className="primary" disabled={!changed}>Save pack</button>
      {!changed && <span className="muted" role="status">{notice}</span>}</div>
  </form>;
}

function OverrideForm({ selection, current, update }: { selection: Selection; current: string; update: Update }) {
  const [prompt, setPrompt] = useState(current);
  return <form className="form-stack details-content" onSubmit={(event) => {
    event.preventDefault();
    void update({ kind: "override", selection, prompt }).catch(() => {});
  }}>
    <label>Replace the expression prompt for this slot
      <textarea value={prompt} maxLength={8000} rows={3} onChange={(event) => setPrompt(event.target.value)} />
    </label>
    <button disabled={current === prompt}>Save override</button>
  </form>;
}

export function SpriteInspector({ project, selection, candidate, update, generate, importSprite, imageAction, cancel,
  deleteCandidate, needsToken, busy, bulkRunning, allowance, upscale, history }: {
  project: Project; selection: Selection; candidate?: Candidate; update: Update;
  generate: (seed?: number) => void; importSprite: () => void;
  imageAction: "generate" | "upscale" | null; cancel: () => void;
  deleteCandidate: () => void; needsToken: boolean; busy: boolean; bulkRunning: boolean;
  allowance: AccountAllowance | null; upscale: () => void; history: React.ReactNode;
}) {
  const { character, outfit, emotion, slot } = findSelection(project, selection);
  const recipe = buildRecipe(project, selection);
  const { settings } = recipe;
  const spec = modelSpec(settings.model);
  const { width, height } = dimensionsForSize(settings.size);
  const approved = candidate && candidate.id === slot?.approvedId;
  const originalRecipe = candidate?.recipe;
  const requested = originalRecipe && !candidate?.upscaledFrom && dimensionsForSize(originalRecipe.settings.size);
  const cost = estimateGenerationAnlas(recipe, allowance);
  const upscaleCost = candidate ? upscaleAnlas(candidate) : null;
  const generationCost = cost.total + " Anlas";
  const imageBusy = busy || !!imageAction || bulkRunning;
  const v5Exhausted = spec.metered && allowance?.opus === true && allowance.v5Available === false;
  const generationNote = [
    cost.usesAllowance ? "Uses Opus allowance" : cost.eligibilityUnknown ? "Paid rate before any allowance" : "",
    cost.references ? cost.references + " from Precise References"
      : !spec.references && recipe.references.length ? spec.label + " ignores Precise References" : "",
    v5Exhausted ? "V5 usage limit reached · eligible V4.5 generations included with Opus (check estimate)" : "",
  ].filter(Boolean).join(" · ");
  return <div className="sprite-inspector form-stack">
    <div><h3>{emotion.name}</h3><p className="muted">{character.name} / {outfit.name}</p>
      <p className="muted">{spec.label} · {width} × {height}</p></div>
    <div className="recipe-notes">
      <div><b>Identity</b><p>{character.prompt || (character.references.length === 1 ? "Reference image" : character.references.length ? character.references.length + " reference images" : "Add an identity prompt or reference")}</p></div>
      <div><b>Outfit</b><p>{outfit.prompt || (outfit.references.length === 1 ? "Reference image" : outfit.references.length ? outfit.references.length + " reference images" : "Default appearance")}</p></div>
      <div><b>Expression</b><p>{slot?.override || emotion.prompt || "No expression prompt"}</p></div>
    </div>
    <details><summary>Resolved recipe</summary>
      <div className="form-stack details-content">
        <p className="muted">{settings.steps} steps · CFG {settings.guidance} · {SAMPLERS[settings.sampler]} · Seed {settings.seed ?? "random"}</p>
        <p className="mono prompt-preview">{recipe.prompt}</p>
        {recipe.negative && <p className="mono muted prompt-preview">{recipe.negative}</p>}</div>
    </details>
    <details><summary>Slot prompt override</summary>
      <OverrideForm key={[selection.characterId, selection.outfitId, selection.emotionId].join("/")}
        selection={selection} current={slot?.override ?? ""} update={update} />
    </details>
    <button type="button" className="primary generate" disabled={busy || bulkRunning}
      onClick={() => imageAction ? cancel() : generate()}
      title={imageAction || needsToken ? undefined : "Generate candidate (" + (navigator.platform.startsWith("Mac") ? "⌘↵" : "Ctrl↵") + ")"}>
      {imageAction === "generate" ? "Cancel generation" : imageAction === "upscale" ? "Cancel upscale"
        : needsToken ? "Connect NovelAI" : "Generate candidate"}
      {!imageAction && !needsToken && <span className="anlas-label">Est. {generationCost}</span>}
    </button>
    {!imageAction && !bulkRunning && (needsToken || generationNote) && <p className="muted">{needsToken
      ? "Est. " + generationCost + " · Paid rate before any allowance" : generationNote}</p>}
    <div className="button-row">
      <button type="button" onClick={importSprite} disabled={imageBusy}>Import PNG…</button>
    </div>
    {candidate && (upscaleCost !== null ? <button type="button" className="generate" disabled={imageBusy}
      onClick={upscale} title={candidate.width * UPSCALE_FACTOR + " × " + candidate.height * UPSCALE_FACTOR}>
      Upscale 2× <span className="anlas-label">{upscaleCost} Anlas</span>
    </button> : <p className="muted">Upscale supports up to {MAX_UPSCALE_PIXELS.toLocaleString()} pixels.</p>)}
    {history}
    {candidate && <div className="form-stack candidate-actions">
      <p className="muted">{candidate.width} × {candidate.height} · {candidate.hasAlpha ? "Transparent pixels" : "Opaque"}</p>
      {requested && (candidate.width !== requested.width || candidate.height !== requested.height) &&
        <p className="muted">Requested {requested.width} × {requested.height} from NovelAI</p>}
      <div className="button-row">
        <button type="button" className={approved ? "quiet" : "secondary-highlight"} disabled={busy}
          onClick={() => void update({ kind: "approve", selection, candidateId: approved ? null : candidate.id }).catch(() => {})}>
          {approved ? "Remove approval" : "Approve candidate"}
        </button>
        <button type="button" className="quiet danger-action" disabled={imageBusy} onClick={deleteCandidate}>
          Delete candidate…
        </button>
      </div>
      {originalRecipe && <details><summary>{candidate.upscaledFrom ? "Source generation settings" : "Candidate settings"}</summary>
        <div className="form-stack details-content">
          <p className="muted">{modelSpec(originalRecipe.settings.model).label} · Seed {originalRecipe.settings.seed}</p>
          <p className="mono prompt-preview">{originalRecipe.prompt}</p>
          <button disabled={imageBusy} onClick={() => generate(originalRecipe.settings.seed ?? undefined)}>
            Generate with this seed · Est. {generationCost}
          </button>
        </div>
      </details>}
    </div>}
    <code className="filename">{spriteName(character, outfit, emotion)}</code>
  </div>;
}
