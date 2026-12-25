import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { MODELS, SAMPLERS, SIZES, effectiveSettings, modelSpec, type Settings } from "../shared/models.js";
import {
  approvedSprites, characterForOutfits, expressionForOutfits, expressionOutfitIds,
  expressionsNamed, projectWideExpression, slotKey, slotsForCharacter, slotsForEmotion,
  type Character, type DesktopAPI, type Emotion, type ExpressionEdit, type ExpressionScope, type ExportMode, type ExportProgress,
  type AccountAllowance, type Outfit, type Project,
} from "../shared/project.js";

function isBackdropPoint(
  dialog: HTMLDialogElement,
  event: { target: EventTarget | null; clientX: number; clientY: number },
) {
  if (!dialog.open || event.target !== dialog) return false;
  const rect = dialog.getBoundingClientRect();
  return event.clientX < rect.left
    || event.clientX > rect.right
    || event.clientY < rect.top
    || event.clientY > rect.bottom;
}

export function Modal({ title, close, children, initialFocus, returnFocusTo }: {
  title: string; close: () => void; children: ReactNode;
  initialFocus?: RefObject<HTMLElement | null>; returnFocusTo?: HTMLElement;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const backdropPress = useRef(false);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    initialFocus?.current?.focus();
    return () => {
      dialog.close();
      returnFocusTo?.focus({ preventScroll: true });
    };
  }, [initialFocus, returnFocusTo]);
  return <dialog ref={ref} aria-labelledby="dialog-title"
    onCancel={(event) => { event.preventDefault(); close(); }}
    onPointerDown={(event) => {
      const dialog = event.currentTarget;
      backdropPress.current = event.isPrimary
        && event.button === 0
        && !event.ctrlKey
        && !dialog.querySelector(":popover-open")
        && isBackdropPoint(dialog, event);
    }}
    onPointerUp={(event) => {
      if (!event.isPrimary || event.button !== 0 || event.ctrlKey || !isBackdropPoint(event.currentTarget, event)) {
        backdropPress.current = false;
      }
    }}
    onPointerCancel={() => { backdropPress.current = false; }}
    onContextMenu={() => { backdropPress.current = false; }}
    onClick={(event) => {
      const pressedOnBackdrop = backdropPress.current;
      backdropPress.current = false;
      if (pressedOnBackdrop && event.button === 0 && !event.ctrlKey && isBackdropPoint(event.currentTarget, event)) {
        close();
      }
    }}>
    <header className="dialog-heading">
      <h2 id="dialog-title">{title}</h2>
      <button className="icon-control" type="button" onClick={close} aria-label="Close">×</button>
    </header>
    {children}
  </dialog>;
}

export function messageFor(error: unknown) {
  if (!(error instanceof Error)) return "Something went wrong.";
  return error.message.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, "");
}

const outfitListFormat = new Intl.ListFormat(undefined, { type: "conjunction" });

export function expressionScopeLabel(project: Project, expression: Emotion) {
  const ids = expressionOutfitIds(expression);
  if (!ids.length) return "all outfits in the project";
  return outfitListFormat.format(project.characters.flatMap((character) => character.outfits
    .filter((outfit) => ids.includes(outfit.id)).map((outfit) => character.name + " / " + outfit.name)));
}

export function OutfitPicker({ id, outfits, outfitIds, change, allLabel, disabled }: {
  id: string; outfits: Outfit[]; outfitIds: string[]; change: (ids: string[]) => void; allLabel: string; disabled: boolean;
}) {
  const summary = outfits.filter((outfit) => outfitIds.includes(outfit.id)).map((outfit) => outfit.name).join(", ") || allLabel;
  const labelId = id + "-label";
  const summaryId = id + "-summary";
  return <div className="outfit-picker">
    <span id={labelId}>Outfits (optional)</span>
    <button type="button" className="dropdown-trigger outfit-picker-trigger" popoverTarget={id}
      aria-labelledby={labelId + " " + summaryId} title={summary} disabled={disabled}>
      <span id={summaryId}>{summary}</span>
    </button>
    <div id={id} className="outfit-choices" popover="auto" role="group" aria-labelledby={labelId}>
      <button type="button" className="quiet" disabled={disabled || !outfitIds.length}
        onClick={() => change([])}>Clear selection</button>
      {outfits.map((outfit) => <label className="checkbox" key={outfit.id}>
        <input type="checkbox" checked={outfitIds.includes(outfit.id)} disabled={disabled}
          onChange={(event) => change(event.currentTarget.checked ? [...outfitIds, outfit.id] : outfitIds.filter((id) => id !== outfit.id))} />
        {outfit.name}
      </label>)}
    </div>
  </div>;
}

export function NameDialog({ title, close, save }: {
  title: string; close: () => void; save: (name: string) => Promise<void>;
}) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const nameRef = useRef<HTMLInputElement>(null);
  return <Modal title={title} close={() => { if (!busy) close(); }} initialFocus={nameRef}>
    <form className="form-stack" onSubmit={async (event) => {
      event.preventDefault();
      setBusy(true);
      setError("");
      try { await save(name); close(); } catch (error) { setError(messageFor(error)); }
      finally { setBusy(false); }
    }}>
      <label>Name<input ref={nameRef} required maxLength={90} value={name} onChange={(event) => setName(event.target.value)} /></label>
      {error && <p role="alert" className="form-error">{error}</p>}
      <div className="dialog-actions"><button type="button" onClick={close} disabled={busy}>Cancel</button>
        <button className="primary" disabled={!name.trim() || busy}>{busy ? "Saving…" : "Create"}</button></div>
    </form>
  </Modal>;
}

export function AddExpressionDialog({ project, character, outfitId, close, save }: {
  project: Project; character: Character; outfitId: string; close: () => void;
  save: (edit: ExpressionEdit) => Promise<void>;
}) {
  const [name, setName] = useState("");
  const [expressionId, setExpressionId] = useState("");
  const [targetId, setTargetId] = useState(outfitId);
  const [projectWide, setProjectWide] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const nameRef = useRef<HTMLInputElement>(null);
  const target = character.outfits.find((outfit) => outfit.id === targetId) ?? character.outfits[0];
  const outfitScope = character.name + " / " + target.name;
  const scope: ExpressionScope = projectWide ? { kind: "project" } : { kind: "outfits", outfitIds: [target.id] };
  /** Scoped expressions the chosen scope does not have yet; project scope offers every scoped expression. */
  function availableFor(outfit: Outfit | null) {
    return project.emotions.filter((emotion) => {
      const ids = expressionOutfitIds(emotion);
      return ids.length > 0 && !(outfit && ids.includes(outfit.id));
    });
  }
  /** Keep a chosen expression only while the new scope still offers it. */
  function keepAvailable(current: string, outfit: Outfit | null) {
    return availableFor(outfit).some((emotion) => emotion.id === current) ? current : "";
  }
  const available = availableFor(projectWide ? null : target);
  const chosen = available.find((emotion) => emotion.id === expressionId);
  const named = expressionsNamed(project.emotions, name);
  const resolved = chosen ? undefined : projectWide
    ? projectWideExpression(project, name) : expressionForOutfits(project, name, [target.id]);
  const extending = chosen
    ? characterForOutfits(project, expressionOutfitIds(chosen))?.id === character.id
    : !!resolved && expressionOutfitIds(resolved).length > 0;
  function describeHint() {
    if (chosen) {
      if (projectWide) {
        const copies = expressionsNamed(project.emotions, chosen.name)
          .filter((emotion) => emotion.id !== chosen.id && expressionOutfitIds(emotion).length > 0);
        return "Shares " + chosen.name + " and its prompt with every outfit in the project."
          + (copies.length ? " Same-name copies stay scoped to their own outfits — merge them under Emotion to combine." : "");
      }
      return extending ? "Adds " + target.name + " to the outfits that share " + chosen.name + "."
        : "Copies " + chosen.name + " and its prompt to " + outfitScope + ".";
    }
    if (projectWide) {
      if (resolved) return resolved.name + " is already available to every outfit in the project.";
      if (named.some((emotion) => expressionOutfitIds(emotion).length > 0)) {
        return name.trim() + " already exists in this project — choose it above to share it with the whole project.";
      }
      return "Creates an expression available to every outfit in the project.";
    }
    if (resolved) {
      return extending ? "Adds " + target.name + " to the outfits that share " + resolved.name + "."
        : resolved.name + " is already available to every outfit in the project.";
    }
    return "Creates an expression available only to " + outfitScope + ".";
  }
  const hint = describeHint();
  return <Modal title="Add expression" close={() => { if (!busy) close(); }} initialFocus={nameRef}>
    <form className="form-stack" onSubmit={async (event) => {
      event.preventDefault();
      if (busy) return;
      setBusy(true);
      setError("");
      try {
        await save(chosen
          ? { kind: "assignEmotion", emotionId: chosen.id, scope }
          : { kind: "addEmotion", name, scope });
        close();
      } catch (error) { setError(messageFor(error)); }
      finally { setBusy(false); }
    }}>
      {available.length > 0 && <label>Expression
        <select value={expressionId} disabled={busy} onChange={(event) => setExpressionId(event.target.value)}>
          <option value="">New expression…</option>
          {available.map((emotion) => <option key={emotion.id} value={emotion.id}>
            {emotion.name} · {expressionScopeLabel(project, emotion)}
          </option>)}
        </select>
      </label>}
      {!chosen && <label>Name<input ref={nameRef} required maxLength={90} value={name}
        onChange={(event) => setName(event.target.value)} /></label>}
      <label>Outfit
        <select value={target.id} disabled={busy || projectWide} onChange={(event) => {
          const next = character.outfits.find((outfit) => outfit.id === event.target.value) ?? target;
          setTargetId(next.id);
          setExpressionId((current) => keepAvailable(current, next));
        }}>
          {character.outfits.map((outfit) => <option key={outfit.id} value={outfit.id}>{outfit.name}</option>)}
        </select>
      </label>
      <label className="checkbox">
        <input type="checkbox" checked={projectWide} disabled={busy} onChange={(event) => {
          setProjectWide(event.target.checked);
          setExpressionId((current) => keepAvailable(current, event.target.checked ? null : target));
        }} />
        Whole project
      </label>
      <p className="muted">{hint}</p>
      {error && <p role="alert" className="form-error">{error}</p>}
      <div className="dialog-actions"><button type="button" onClick={close} disabled={busy}>Cancel</button>
        <button className="primary" disabled={busy || (!chosen && !name.trim())}>
          {busy ? "Saving…" : chosen ? (projectWide ? "Share with whole project" : "Assign expression")
            : extending ? "Assign expression" : resolved ? "Open expression" : "Create"}
        </button></div>
    </form>
  </Modal>;
}

export function MergeExpressionDialog({ project, expression, copies, close, merge }: {
  project: Project; expression: Emotion; copies: Emotion[]; close: () => void;
  merge: (duplicateId: string, useDuplicatePrompt: boolean) => Promise<void>;
}) {
  const [duplicateId, setDuplicateId] = useState(copies[0].id);
  const [useDuplicatePrompt, setUseDuplicatePrompt] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const duplicate = copies.find((copy) => copy.id === duplicateId) ?? copies[0];
  const prompt = useDuplicatePrompt ? duplicate : expression;
  const conflictingSlots = slotsForEmotion(project, duplicate.id).some(([key, source]) => {
    const [characterId, outfitId] = key.split("/");
    const target = project.slots[slotKey({ characterId, outfitId, emotionId: expression.id })];
    return !!target && ((!!target.override && !!source.override && target.override !== source.override)
      || (!!target.approvedId && !!source.approvedId));
  });
  return <Modal title="Merge duplicate expression" close={() => { if (!busy) close(); }}>
    <form className="form-stack" onSubmit={async (event) => {
      event.preventDefault();
      if (busy) return;
      setBusy(true);
      setError("");
      try { await merge(duplicate.id, useDuplicatePrompt); close(); }
      catch (error) { setError(messageFor(error)); }
      finally { setBusy(false); }
    }}>
      <p className="muted">Combine the outfits and candidates under the filename component <code>{expression.slug}</code>.</p>
      {copies.length > 1 && <label>Copy to merge
        <select value={duplicate.id} disabled={busy} onChange={(event) => setDuplicateId(event.target.value)}>
          {copies.map((copy) => <option key={copy.id} value={copy.id}>{copy.slug} · {expressionScopeLabel(project, copy)}</option>)}
        </select>
      </label>}
      <label>Shared prompt to keep
        <select value={useDuplicatePrompt ? "duplicate" : "current"} disabled={busy}
          onChange={(event) => setUseDuplicatePrompt(event.target.value === "duplicate")}>
          <option value="current">{expression.slug} · {expressionScopeLabel(project, expression)}</option>
          <option value="duplicate">{duplicate.slug} · {expressionScopeLabel(project, duplicate)}</option>
        </select>
      </label>
      <div className="recipe-notes">
        <div><b>Expression prompt</b><p>{prompt.prompt || "Empty"}</p></div>
        {prompt.negative && <div><b>Negative prompt</b><p>{prompt.negative}</p></div>}
      </div>
      {conflictingSlots && <p className="muted">For an outfit with two approvals or conflicting overrides, keep the current entry’s approval or override.</p>}
      {error && <p role="alert" className="form-error">{error}</p>}
      <div className="dialog-actions">
        <button type="button" disabled={busy} onClick={close} autoFocus>Cancel</button>
        <button className="primary" disabled={busy}>{busy ? "Merging…" : "Merge expressions"}</button>
      </div>
    </form>
  </Modal>;
}

export function GenerationSettingsDialog({ settings, allowance, close, save }: {
  settings: Settings; allowance: AccountAllowance | null; close: () => void; save: (settings: Settings) => Promise<void>;
}) {
  const [draft, setDraft] = useState({
    ...settings, steps: String(settings.steps), guidance: String(settings.guidance), seed: String(settings.seed ?? ""),
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const next: Settings = { ...draft, steps: Number(draft.steps), guidance: Number(draft.guidance),
    seed: draft.seed === "" ? null : Number(draft.seed) };
  const spec = modelSpec(draft.model);
  const effective = effectiveSettings(next);
  const v5Exhausted = spec.metered && allowance?.opus === true && allowance.v5Available === false;

  return <Modal title="Project generation settings" close={() => { if (!busy) close(); }}>
    <form className="form-stack" onSubmit={async (event) => {
      event.preventDefault();
      if (busy) return;
      setBusy(true);
      setError("");
      try { await save(next); close(); }
      catch (error) { setError(messageFor(error)); }
      finally { setBusy(false); }
    }}>
      <p className="muted">Defaults for new generations and bulk runs in this project.</p>
      <div className="input-pair">
        <label>Model<select autoFocus value={draft.model} disabled={busy}
          onChange={(event) => setDraft({ ...draft, model: event.target.value as Settings["model"] })}>
          {Object.entries(MODELS).map(([value, { label }]) => <option value={value} key={value}>{label}</option>)}
        </select></label>
        <label>Resolution<select value={draft.size} disabled={busy}
          onChange={(event) => setDraft({ ...draft, size: event.target.value as Settings["size"] })}>
          {Object.entries(SIZES).map(([value, name]) => <option value={value} key={value}>{name}</option>)}
        </select></label>
      </div>
      <div className="input-pair">
        <label>Steps<input type="number" min={1} max={50} required value={draft.steps} disabled={busy}
          onChange={(event) => setDraft({ ...draft, steps: event.target.value })} /></label>
        <label>CFG guidance<input type="number" min={1} max={10} step="any" required value={draft.guidance} disabled={busy}
          onChange={(event) => setDraft({ ...draft, guidance: event.target.value })} /></label>
      </div>
      <div className="input-pair">
        <label>Sampler<select value={draft.sampler} disabled={busy}
          onChange={(event) => setDraft({ ...draft, sampler: event.target.value as Settings["sampler"] })}>
          {Object.entries(SAMPLERS).map(([value, name]) => <option value={value} key={value}>{name}</option>)}
        </select></label>
        <label>Seed (optional)<input type="number" min={0} max={0xffff_ffff} value={draft.seed} placeholder="Random" disabled={busy}
          onChange={(event) => setDraft({ ...draft, seed: event.target.value })} /></label>
      </div>
      {spec.forced && <p className="muted">{spec.label} uses {effective.steps} steps and {SAMPLERS[effective.sampler]}.
        Your saved steps and sampler apply when you switch models.</p>}
      {!spec.references && <p className="muted">{spec.label} does not support Precise References. Saved references are
        ignored until you switch models.</p>}
      {spec.references && !spec.alpha && <p className="muted">{spec.label} has no native transparency, so sprites come back opaque. It also
        ignores Outfit References and caps reference strength at {spec.references.maxStrength}.</p>}
      {v5Exhausted && <p className="muted">Your Opus V5 usage limit is reached, so V5 generations cost Anlas. Eligible
        V4.5 generations are included with Opus; check the estimate before generating.</p>}
      {spec.alpha && <label className="checkbox"><input type="checkbox" checked={draft.transparent} disabled={busy}
        onChange={(event) => setDraft({ ...draft, transparent: event.target.checked })} /> Transparent background</label>}
      {error && <p role="alert" className="form-error">{error}</p>}
      <div className="dialog-actions">
        <button type="button" disabled={busy} onClick={close}>Cancel</button>
        <button className="primary" disabled={busy}>{busy ? "Saving…" : "Save defaults"}</button>
      </div>
    </form>
  </Modal>;
}

export function DeleteDialog({ title, close, remove, children, confirmLabel = "Delete", confirmDisabled = false }: {
  title: string; close: () => void; remove: () => Promise<void>;
  children: ReactNode | ((busy: boolean) => ReactNode); confirmLabel?: string; confirmDisabled?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const cancel = useRef<HTMLButtonElement>(null);

  async function confirm() {
    setBusy(true);
    setError("");
    try { await remove(); close(); } catch (error) { setError(messageFor(error)); }
    finally { setBusy(false); }
  }

  return <Modal title={title} close={() => { if (!busy) close(); }} initialFocus={cancel}>
    <div className="form-stack">
      {typeof children === "function" ? children(busy) : children}
      {error && <p role="alert" className="form-error">{error}</p>}
      <div className="dialog-actions">
        <button type="button" ref={cancel} onClick={close} disabled={busy}>Cancel</button>
        <button type="button" className="danger-action" onClick={() => void confirm()} disabled={busy || confirmDisabled}>
          {busy ? "Deleting…" : confirmLabel}
        </button>
      </div>
    </div>
  </Modal>;
}

export function BulkDeleteDialog({ project, character, close, remove }: {
  project: Project; character: Character; close: () => void; remove: (outfitIds: string[]) => Promise<void>;
}) {
  const [outfitIds, setOutfitIds] = useState<string[]>([]);
  const slots = slotsForCharacter(project, character.id, outfitIds);
  const candidates = slots.reduce((total, [, slot]) => total + slot.candidates.length, 0);
  const approvals = slots.filter(([, slot]) => !!slot.approvedId).length;
  const scope = outfitIds.length ? "the selected outfits" : "all outfits";
  return <DeleteDialog title={"Bulk delete candidates for " + character.name + "?"} confirmLabel="Delete candidates"
    close={close} remove={() => remove(outfitIds)} confirmDisabled={!candidates}>
    {(busy) => <>
      <OutfitPicker id="delete-outfits" outfits={character.outfits} outfitIds={outfitIds}
        change={setOutfitIds} allLabel="All outfits" disabled={busy} />
      <p className="muted" aria-live="polite">{candidates
        ? <>This permanently removes {candidates} {candidates === 1 ? "image" : "images"} from {scope}
          {approvals ? ", including " + approvals + " approved for export" : ""}.</>
        : "There are no candidates in " + scope + "."}</p>
    </>}
  </DeleteDialog>;
}

type TokenStatus = Awaited<ReturnType<DesktopAPI["load"]>>["token"];
export function ConnectionDialog({ api, status, onStatus, close }: {
  api: DesktopAPI; status: TokenStatus; onStatus: (status: TokenStatus) => void; close: () => void;
}) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function act(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try { await action(); } catch (error) { setError(messageFor(error)); }
    finally { setBusy(false); }
  }
  return <Modal title="NovelAI connection" close={close}>
    <form className="form-stack" onSubmit={(event) => {
      event.preventDefault();
      void act(async () => { onStatus(await api.connect(value)); setValue(""); close(); });
    }}>
      <p className="muted">{status === "saved" ? "Connected · Token stored in the system credential store"
        : status === "session" ? "Connected · Token available for this session"
          : "Enter a Persistent API Token from NovelAI’s account settings."}</p>
      <label>Persistent API Token
        <input autoFocus type="password" value={value} onChange={(event) => setValue(event.target.value)}
          autoComplete="off" spellCheck={false} maxLength={2048} placeholder={status === "missing" ? "Paste your token" : "Enter a replacement token"} />
      </label>
      {error && <p role="alert" className="form-error">{error}</p>}
      <div className="dialog-actions spread">
        <button type="button" onClick={() => void act(() => api.openLibrary())} disabled={busy}>Open library folder</button>
        <div className="button-row">
          {status !== "missing" && <button type="button" disabled={busy}
            onClick={() => void act(async () => { await api.forgetToken(); onStatus("missing"); })}>Disconnect</button>}
          <button className="primary" disabled={!value.trim() || busy}>{busy ? "Connecting…" : "Verify token"}</button>
        </div>
      </div>
    </form>
  </Modal>;
}

export function ExportDialog({ api, project, characterId, close, notice }: {
  api: DesktopAPI; project: Project; characterId?: string; close: () => void; notice: (message: string) => void;
}) {
  const [mode, setMode] = useState<ExportMode>("portable");
  const [group, setGroup] = useState(characterId ?? project.characters[0]?.id ?? "");
  const [outfit, setOutfit] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [progress, setProgress] = useState<ExportProgress | null>(null);
  useEffect(() => api.onExportUpdate(setProgress), [api]);
  const groupOutfits = project.characters.find((character) => character.id === group)?.outfits ?? [];
  const sprites = mode === "group" ? approvedSprites(project, group, outfit || undefined) : approvedSprites(project);
  const description = {
    portable: "A single ZIP of approved PNGs with self-describing filenames.",
    group: "Import this ZIP into the matching group in Lumiverse’s Expressions tab.",
    charx: "Choose an existing Lumiverse CHARX to add group mappings and save an updated copy.",
  }[mode];
  return <Modal title="Export pack" close={close}>
    <form className="form-stack" onSubmit={async (event) => {
      event.preventDefault();
      setBusy(true);
      setError("");
      setProgress(null);
      try {
        const file = await api.exportPack(project.id, mode, group, outfit || undefined);
        if (file) { notice("Exported " + file); close(); }
      } catch (error) { setError(messageFor(error)); }
      finally { setBusy(false); }
    }}>
      <label>Format<select value={mode} onChange={(event) => setMode(event.target.value as ExportMode)}>
        <option value="portable">Portable ZIP</option><option value="group">Lumiverse group ZIP</option><option value="charx">Update Lumiverse CHARX</option>
      </select></label>
      {mode === "group" && <>
        <label>Character group<select value={group} onChange={(event) => { setGroup(event.target.value); setOutfit(""); }}>
          {project.characters.map((character) => <option key={character.id} value={character.id}>{character.name}</option>)}
        </select></label>
        <label>Outfits<select value={outfit} onChange={(event) => setOutfit(event.target.value)}>
          <option value="">All outfits</option>
          {groupOutfits.map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}
        </select></label>
      </>}
      <p className="muted">{description}</p>
      <div className="export-list">
        <b>{sprites.length} approved {sprites.length === 1 ? "sprite" : "sprites"}</b>
        {sprites.slice(0, 6).map(({ filename }) => <code key={filename}>{filename}</code>)}
        {sprites.length > 6 && <span className="muted">+{sprites.length - 6} more</span>}
      </div>
      {busy && progress && <p className="muted" role="status">
        {progress.completed} of {progress.total} entries · {(progress.bytes / 1024 / 1024).toFixed(1)} MB written
      </p>}
      {error && <p role="alert" className="form-error">{error}</p>}
      <div className="dialog-actions">
        {busy
          ? <button type="button" onClick={() => void api.cancelExport()}>Stop export</button>
          : <button type="button" onClick={close}>Cancel</button>}
        <button className="primary" disabled={!sprites.length || busy}>{busy ? "Exporting…" : mode === "charx" ? "Choose card…" : "Save ZIP…"}</button>
      </div>
    </form>
  </Modal>;
}
