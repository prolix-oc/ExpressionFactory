import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type Dispatch, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type SetStateAction } from "react";
import {
  approvedSprites, assetURL, characterSlots, emotionsForOutfit, expressionForOutfits, findSelection,
  isEmptySlot, mergeableExpressions, projectWideExpression, slotKey,
  slotsForCharacter, slotsForEmotion,
  type AccountAllowance, type AnlasBalance, type BulkAction, type BulkProgress, type Candidate, type DesktopAPI, type Edit, type ExpressionEdit, type OpusUsage,
  type Project, type Selection,
} from "../shared/project.js";
import { dimensionsForSize, modelSpec } from "../shared/models.js";
import { bulkUpscaleTargets, pendingUpscaleIds, upscaleResults } from "../shared/anlas.js";
import {
  AddExpressionDialog, BulkDeleteDialog, ConnectionDialog, DeleteDialog, ExportDialog, GenerationSettingsDialog, MergeExpressionDialog,
  Modal, NameDialog, expressionScopeLabel, messageFor,
} from "./dialogs.js";
import { IdentityForm, PackForm, PANELS, SpriteInspector, type Panel } from "./Inspector.js";
import { ApproveUpscalesDialog, BulkDialog, BulkStatus } from "./BulkGeneration.js";
import {
  DEFAULT_RATIOS, computeColumns, parseStoredRatios, resizeSideToPixels,
  type WorkspaceRatios,
} from "../shared/layout.js";

declare global { interface Window { expressionFactory: DesktopAPI } }
const api = window.expressionFactory;
const titlebarClass = navigator.platform.startsWith("Mac") ? "titlebar mac"
  : navigator.platform.startsWith("Win") ? "titlebar win" : "titlebar";
type ModalName = "project" | "character" | "outfit" | "emotion" | "connection" | "export"
  | "deleteCandidate" | "bulkDelete" | "deleteEmotion" | "mergeEmotion" | "generationSettings" | "bulkGenerate" | "bulkUpscale";
type PreviewBackground = "dark" | "light" | "checker";
type TokenStatus = Awaited<ReturnType<DesktopAPI["load"]>>["token"];
type PreviewTarget = { selection: Selection; candidateId: string; trigger: HTMLButtonElement };
type UpscaleOffer = { projectId: string; characterId: string; characterName: string; candidateIds: string[]; open: boolean };

const RATIOS_STORAGE_KEY = "expression-factory:workspace-ratios";

function loadStoredRatios(): WorkspaceRatios {
  try { return parseStoredRatios(window.localStorage.getItem(RATIOS_STORAGE_KEY)); }
  catch { return DEFAULT_RATIOS; }
}

function saveStoredRatios(ratios: WorkspaceRatios) {
  try { window.localStorage.setItem(RATIOS_STORAGE_KEY, JSON.stringify(ratios)); }
  catch { /* Ignore storage restrictions. */ }
}
const percentFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const anlasFormat = new Intl.NumberFormat(undefined);

function OpusUsageSegment({ usage, exhausted }: { usage: OpusUsage; exhausted: boolean }) {
  const { remainingPercent, extraPercent, refillPercentPerDay } = usage;
  const remaining = percentFormat.format(remainingPercent) + "% left";
  const extra = extraPercent > 0 ? " · +" + percentFormat.format(extraPercent) + "% extra" : "";
  const refill = refillPercentPerDay && remainingPercent < 100
    ? " · Refills at " + percentFormat.format(refillPercentPerDay) + "% per day" : "";
  return <span className="account-meter" title={"Opus V5 usage · " + (exhausted
    ? "limit reached — V5 generations cost Anlas; eligible V4.5 generations are included with Opus (check the estimate)" : remaining + extra + refill)}>
    Opus <strong>{exhausted ? "V5 limit reached" : remaining}</strong>{extra}
  </span>;
}

function AnlasBalanceSegment({ anlas }: { anlas: AnlasBalance }) {
  const total = anlas.subscription + anlas.purchased;
  const breakdown = [
    anlas.subscription > 0 ? anlasFormat.format(anlas.subscription) + " subscription" : "",
    anlas.purchased > 0 ? anlasFormat.format(anlas.purchased) + " purchased" : "",
  ].filter(Boolean).join(" + ");
  return <span className="account-meter" title={"Anlas balance · " + (breakdown || "0 Anlas remaining")}>
    Anlas <strong>{anlasFormat.format(total)}</strong>
  </span>;
}

function AccountMeters({ allowance }: { allowance: AccountAllowance }) {
  if (!allowance.usage && !allowance.anlas) return null;
  return <span className="account-meters">
    {allowance.usage && <OpusUsageSegment usage={allowance.usage} exhausted={allowance.v5Available === false} />}
    {allowance.anlas && <AnlasBalanceSegment anlas={allowance.anlas} />}
  </span>;
}

function tileId(selection: Selection) { return "sprite-" + slotKey(selection).replaceAll("/", "-"); }

function previewRatio({ width, height }: Pick<Candidate, "width" | "height">) {
  return { "--preview-ratio": width / height } as CSSProperties;
}

function pixelSize({ width, height }: Pick<Candidate, "width" | "height">) {
  return width + " × " + height;
}

function ThumbnailPreview({ candidate, label, background, frame, open }: {
  candidate: Candidate; label: string; background: PreviewBackground; frame: "sprite-art" | "history-image";
  open: (trigger: HTMLButtonElement) => void;
}) {
  return <button type="button" className="thumbnail-preview" aria-label={label} aria-haspopup="dialog"
    onClick={(event) => open(event.currentTarget)}>
    <span className={frame + " " + background} style={previewRatio(candidate)}>
      <img alt="" src={assetURL(candidate.id, true)} loading="lazy" />
    </span>
    <span className="preview-icon" aria-hidden="true" />
  </button>;
}

const MIN_ZOOM = 1;
const MAX_ZOOM = 8;
const ZOOM_STEP = 1.25;

function clampZoom(zoom: number) {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
}

function ZoomFigure({ item, label, background, zoom, setZoom, action }: {
  item: Candidate; label: string; background: PreviewBackground; zoom: number; setZoom: Dispatch<SetStateAction<number>>;
  action?: ReactNode;
}) {
  const artRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const anchor = useRef<{ fx: number; fy: number; clientX: number; clientY: number } | null>(null);
  const drag = useRef<{ x: number; y: number } | null>(null);
  const zoomed = zoom > MIN_ZOOM;

  useEffect(() => {
    const art = artRef.current;
    if (!art) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const canvas = canvasRef.current;
      if (canvas) {
        const rect = canvas.getBoundingClientRect();
        anchor.current = {
          fx: (event.clientX - rect.left) / rect.width, fy: (event.clientY - rect.top) / rect.height,
          clientX: event.clientX, clientY: event.clientY,
        };
      }
      setZoom((current) => clampZoom(current * Math.exp(-event.deltaY * 0.0022)));
    };
    art.addEventListener("wheel", onWheel, { passive: false });
    return () => art.removeEventListener("wheel", onWheel);
  }, [setZoom]);

  useLayoutEffect(() => {
    const art = artRef.current;
    const canvas = canvasRef.current;
    if (!art || !canvas) return;
    const pending = anchor.current;
    anchor.current = null;
    if (zoom === MIN_ZOOM) { art.scrollLeft = 0; art.scrollTop = 0; return; }
    if (!pending) return;
    // Keep the point under the pointer fixed while the artwork grows around it.
    const rect = canvas.getBoundingClientRect();
    art.scrollLeft += rect.left + pending.fx * rect.width - pending.clientX;
    art.scrollTop += rect.top + pending.fy * rect.height - pending.clientY;
  }, [zoom]);

  return <figure>
    <div className="compare-art" ref={artRef} data-zoomed={zoomed || undefined} tabIndex={0}
      role="group" aria-label={label + " — drag or scroll to pan"}
      onPointerDown={(event) => {
        if (event.button !== 0 || !zoomed) return;
        drag.current = { x: event.clientX, y: event.clientY };
        try { event.currentTarget.setPointerCapture(event.pointerId); }
        catch { /* Synthetic pointer events may not support capture. */ }
      }}
      onPointerMove={(event) => {
        const from = drag.current;
        if (!from) return;
        event.currentTarget.scrollLeft -= event.clientX - from.x;
        event.currentTarget.scrollTop -= event.clientY - from.y;
        drag.current = { x: event.clientX, y: event.clientY };
      }}
      onPointerUp={() => { drag.current = null; }}
      onPointerCancel={() => { drag.current = null; }}>
      <div className="compare-canvas" ref={canvasRef}
        style={{ "--zoom": zoom, "--ratio": item.width / item.height, "--natural-width": item.width } as CSSProperties}>
        <img className={background} alt={label} src={assetURL(item.id)} draggable={false} />
      </div>
    </div>
    <figcaption>{label} · {pixelSize(item)}{action}</figcaption>
  </figure>;
}

function DownloadButton({ projectId, selection, candidate, label }: {
  projectId: string; selection: Selection; candidate: Candidate; label: string;
}) {
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  async function download() {
    if (saving) return;
    window.clearTimeout(timer.current);
    setSaving(true);
    setStatus(null);
    try {
      const name = await api.downloadCandidate(projectId, selection, candidate.id);
      setStatus({ ok: true, text: "Saved " + name + " to Downloads" });
      timer.current = window.setTimeout(() => setStatus(null), 4000);
    } catch (error) {
      setStatus({ ok: false, text: messageFor(error) });
    } finally {
      setSaving(false);
    }
  }
  return <>
    <button type="button" className="icon-control quiet" aria-label={"Download " + label.toLowerCase()}
      title="Save a copy to Downloads" disabled={saving} onClick={() => void download()}>
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"
        strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M8 2v8" /><path d="M4.5 6.5 8 10l3.5-3.5" /><path d="M2.5 13.5h11" />
      </svg>
    </button>
    {status && <span role="status" className={status.ok ? undefined : "form-error"}>{status.text}</span>}
  </>;
}

function CandidatePreview({ project, target, background, close }: {
  project: Project; target: PreviewTarget; background: PreviewBackground; close: () => void;
}) {
  const { emotion, slot } = findSelection(project, target.selection);
  const candidate = slot?.candidates.find((item) => item.id === target.candidateId);
  const [zoom, setZoom] = useState(MIN_ZOOM);
  if (!candidate) return null;
  const approved = slot?.candidates.find((item) => item.id === slot.approvedId);
  const images = approved && approved.id !== candidate.id ? [candidate, approved] : [candidate];
  return <Modal title={emotion.name + " preview"} close={close} returnFocusTo={target.trigger}>
    <div className="zoom-controls" role="group" aria-label="Zoom">
      <button type="button" className="icon-control" aria-label="Zoom out" disabled={zoom <= MIN_ZOOM}
        onClick={() => setZoom((current) => clampZoom(current / ZOOM_STEP))}>−</button>
      <span className="zoom-level">{Math.round(zoom * 100)}%</span>
      <button type="button" className="icon-control" aria-label="Zoom in" disabled={zoom >= MAX_ZOOM}
        onClick={() => setZoom((current) => clampZoom(current * ZOOM_STEP))}>+</button>
      <button type="button" className="quiet" disabled={zoom === MIN_ZOOM} onClick={() => setZoom(MIN_ZOOM)}>Fit</button>
      <span className="muted">Scroll to zoom · drag to pan</span>
    </div>
    <div className="compare">
      {images.map((item) => {
        const label = item.id === approved?.id ? "Approved sprite" : "Candidate";
        return <ZoomFigure key={item.id} item={item} label={label} background={background} zoom={zoom} setZoom={setZoom}
          action={<DownloadButton projectId={project.id} selection={target.selection} candidate={item} label={label} />} />;
      })}
    </div>
  </Modal>;
}

export function App() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState("");
  const [characterId, setCharacterId] = useState("");
  const [outfitId, setOutfitId] = useState("");
  const [emotionId, setEmotionId] = useState("");
  const [candidateId, setCandidateId] = useState("");
  const [selectedPanel, setPanel] = useState<Panel>("Sprite");
  const [background, setBackground] = useState<PreviewBackground>("dark");
  const [modal, setModal] = useState<ModalName | PreviewTarget | null>(null);
  const [token, setToken] = useState<TokenStatus>("missing");
  const [connectionVersion, setConnectionVersion] = useState(0);
  const [accountAllowance, setAccountAllowance] = useState<AccountAllowance | null>(null);
  const refreshAccountRef = useRef<(() => void) | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [imageAction, setImageAction] = useState<"generate" | "upscale" | null>(null);
  const [bulk, setBulk] = useState<BulkProgress | null>(null);
  const [upscaleOffer, setUpscaleOffer] = useState<UpscaleOffer | null>(null);
  const upscaleRun = useRef<{ projectId: string; characterId: string; characterName: string; sources: Set<string>; latest: Project | null } | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [ratios, setRatios] = useState<WorkspaceRatios>(loadStoredRatios);
  const [workspaceWidth, setWorkspaceWidth] = useState(0);
  const [resizingSide, setResizingSide] = useState<"left" | "right" | null>(null);
  const workspaceRef = useRef<HTMLDivElement>(null);
  const leftHandleRef = useRef<HTMLDivElement>(null);
  const rightHandleRef = useRef<HTMLDivElement>(null);
  const ratiosRef = useRef(ratios);
  ratiosRef.current = ratios;
  const bulkRunning = bulk?.phase === "running" || bulk?.phase === "stopping";

  useEffect(() => {
    if (!api) { setError("Open Expression Factory from the desktop application."); setLoaded(true); return; }
    const unsubscribe = api.onBulkUpdate(({ progress, project: updated }) => {
      setBulk(progress);
      if (updated) acceptProject(updated);
      if (updated || progress.phase === "failed" || progress.phase === "stopped") {
        refreshAccountRef.current?.();
      }
      if (progress.action === "upscale" && (progress.phase === "running" || progress.phase === "stopping")) {
        setUpscaleOffer(null);
      }
      const run = upscaleRun.current;
      if (!run || progress.action !== "upscale") return;
      if (updated?.id === run.projectId) run.latest = updated;
      if (progress.phase === "running" || progress.phase === "stopping") return;
      upscaleRun.current = null;
      const candidateIds = run.latest ? upscaleResults(run.latest, run.sources) : [];
      if (candidateIds.length) {
        setUpscaleOffer({
          projectId: run.projectId, characterId: run.characterId,
          characterName: run.characterName, candidateIds, open: true,
        });
      }
    });
    void api.load().then(({ projects, token, bulk }) => {
      setProjects(projects);
      setProjectId(projects[0]?.id ?? "");
      setToken(token);
      setBulk(bulk);
    }).catch((error) => setError(messageFor(error))).finally(() => setLoaded(true));
    return unsubscribe;
  }, []);

  useEffect(() => {
    if (token === "missing") {
      refreshAccountRef.current = null;
      return;
    }
    let current = true;
    let inFlight = false;
    let queued = false;
    function refresh() {
      if (!current) return;
      if (inFlight) { queued = true; return; }
      inFlight = true;
      queued = false;
      void api.accountAllowance().catch(() => null).then((allowance) => {
        inFlight = false;
        if (!current) return;
        setAccountAllowance(allowance);
        if (queued) refresh();
      });
    }
    refreshAccountRef.current = refresh;
    refresh();
    window.addEventListener("focus", refresh);
    const heartbeat = window.setInterval(() => { if (!document.hidden) refresh(); }, 60_000);
    return () => {
      current = false;
      refreshAccountRef.current = null;
      window.removeEventListener("focus", refresh);
      window.clearInterval(heartbeat);
    };
  }, [token, connectionVersion]);

  const project = projects.find((item) => item.id === projectId);
  const character = project?.characters.find((item) => item.id === characterId) ?? project?.characters[0];
  const slots = project && character ? characterSlots(project, character) : [];
  const outfit = character?.outfits.find((item) => item.id === (outfitId || slots[0]?.outfitId)) ?? character?.outfits[0];
  const outfitExpressions = project && outfit ? emotionsForOutfit(project, outfit.id) : [];
  const emotion = outfitExpressions.find((item) => item.id === emotionId) ?? outfitExpressions[0];
  const selection = character && outfit && emotion ?
    { characterId: character.id, outfitId: outfit.id, emotionId: emotion.id } : null;
  const panel = !selection && (selectedPanel === "Sprite" || selectedPanel === "Emotion") ? "Character" : selectedPanel;
  const slot = project && selection ? findSelection(project, selection).slot : undefined;
  const candidate = slot?.candidates.find((item) => item.id === candidateId) ?? slot?.candidates[0];
  const approvedCount = project ? approvedSprites(project).length : 0;
  const emptyPreview = project ? previewRatio(dimensionsForSize(project.settings.size)) : undefined;
  const selectedKey = selection ? slotKey(selection) : "";
  const showInspector = Boolean(project && (character || panel === "Pack"));
  const columnLayout = computeColumns(workspaceWidth, ratios, showInspector);

  function applyWorkspaceStyles(element: HTMLDivElement | null, width: number, nextRatios: WorkspaceRatios, inspectorOpen: boolean) {
    if (!element) return;
    if (width <= 0) return;
    const computed = computeColumns(width, nextRatios, inspectorOpen);
    if (computed.stacked) {
      element.style.removeProperty("--sidebar-width");
      element.style.removeProperty("--inspector-width");
      return;
    }
    element.style.setProperty("--sidebar-width", computed.leftPx + "px");
    if (inspectorOpen) element.style.setProperty("--inspector-width", computed.rightPx + "px");
    else element.style.removeProperty("--inspector-width");
  }

  useLayoutEffect(() => {
    const element = workspaceRef.current;
    if (!element) return;
    const syncWidth = (nextWidth: number) => {
      const rounded = Math.round(nextWidth);
      setWorkspaceWidth((previous) => (previous === rounded ? previous : rounded));
      applyWorkspaceStyles(element, rounded, ratiosRef.current, showInspector);
    };
    syncWidth(element.clientWidth);
    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver((entries) => {
        const width = entries[0]?.contentRect.width ?? element.clientWidth;
        syncWidth(width);
      });
      observer.observe(element);
      return () => observer.disconnect();
    }
    const onResize = () => syncWidth(element.clientWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [showInspector]);

  useLayoutEffect(() => {
    applyWorkspaceStyles(workspaceRef.current, workspaceWidth, ratios, showInspector);
  }, [workspaceWidth, ratios, showInspector]);

  function updateRatios(next: WorkspaceRatios) {
    ratiosRef.current = next;
    setRatios(next);
    saveStoredRatios(next);
  }

  function startResize(side: "left" | "right", event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    const element = workspaceRef.current;
    if (!element) return;
    const width = Math.round(element.clientWidth);
    const initial = computeColumns(width, ratiosRef.current, showInspector);
    if (initial.stacked) return;
    event.preventDefault();
    try { event.currentTarget.setPointerCapture(event.pointerId); }
    catch { /* Synthetic pointer events may not support capture. */ }
    const startX = event.clientX;
    const startPx = side === "left" ? initial.leftPx : initial.rightPx;
    const lockedOtherPx = side === "left" ? initial.rightPx : initial.leftPx;
    const startingRatios = ratiosRef.current;
    let latestRatios = startingRatios;
    setResizingSide(side);

    const move = (moveEvent: PointerEvent) => {
      const delta = moveEvent.clientX - startX;
      const targetPx = side === "left" ? startPx + delta : startPx - delta;
      latestRatios = resizeSideToPixels(width, startingRatios, showInspector, side, targetPx, lockedOtherPx);
      ratiosRef.current = latestRatios;
      applyWorkspaceStyles(element, width, latestRatios, showInspector);
      const live = computeColumns(width, latestRatios, showInspector);
      const handle = side === "left" ? leftHandleRef.current : rightHandleRef.current;
      if (handle) handle.setAttribute("aria-valuenow", String(side === "left" ? live.leftPx : live.rightPx));
    };

    const finish = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      setResizingSide(null);
      updateRatios(latestRatios);
    };

    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
  }

  function handleResizeKey(side: "left" | "right", event: ReactKeyboardEvent<HTMLDivElement>) {
    if (columnLayout.stacked) return;
    const step = event.shiftKey ? 48 : 16;
    const currentPx = side === "left" ? columnLayout.leftPx : columnLayout.rightPx;
    let targetPx: number | null = null;
    if (event.key === "ArrowLeft") targetPx = currentPx + (side === "left" ? -step : step);
    else if (event.key === "ArrowRight") targetPx = currentPx + (side === "left" ? step : -step);
    else if (event.key === "Home") targetPx = side === "left" ? columnLayout.minLeft : columnLayout.minRight;
    else if (event.key === "End") targetPx = side === "left" ? columnLayout.maxLeft : columnLayout.maxRight;
    if (targetPx === null) return;
    event.preventDefault();
    updateRatios(resizeSideToPixels(workspaceWidth, ratiosRef.current, showInspector, side, targetPx));
  }

  function resetSideRatio(side: "left" | "right") {
    updateRatios({
      left: side === "left" ? DEFAULT_RATIOS.left : ratiosRef.current.left,
      right: side === "right" ? DEFAULT_RATIOS.right : ratiosRef.current.right,
    });
  }

  function acceptProject(updated: Project) {
    setProjects((prior) => prior.some((item) => item.id === updated.id)
      ? prior.map((item) => item.id === updated.id ? updated : item) : [...prior, updated]);
  }

  function chooseProject(id: string) {
    setProjectId(id);
    setCharacterId("");
    setOutfitId("");
    setEmotionId("");
    setCandidateId("");
    setPanel("Sprite");
  }

  function chooseCharacter(id: string) {
    setCharacterId(id);
    setOutfitId("");
    setCandidateId("");
    setPanel("Sprite");
  }

  function chooseSlot(selected: Selection, focus = false) {
    setOutfitId(selected.outfitId);
    setEmotionId(selected.emotionId);
    setCandidateId("");
    setPanel("Sprite");
    if (focus) document.getElementById(tileId(selected))?.focus();
  }

  async function update(edit: Edit) {
    if (!project) throw new Error("Create a project first.");
    setError("");
    try {
      const updated = await api.edit(project.id, edit);
      acceptProject(updated);
      return updated;
    } catch (error) {
      setError(messageFor(error));
      throw error;
    }
  }

  async function createNamed(name: string) {
    if (modal === "project") {
      const created = await api.create(name);
      acceptProject(created);
      chooseProject(created.id);
    } else if (modal === "character") {
      const updated = await update({ kind: "addCharacter", name });
      chooseCharacter(updated.characters.at(-1)!.id);
      setPanel("Character");
    } else if (modal === "outfit" && character) {
      const updated = await update({ kind: "addOutfit", characterId: character.id, name });
      setOutfitId(updated.characters.find((item) => item.id === character.id)!.outfits.at(-1)!.id);
      setCandidateId("");
      setPanel("Outfit");
    }
  }

  async function addExpression(edit: ExpressionEdit) {
    const updated = await update(edit);
    const outfitIds = edit.scope.kind === "outfits" ? edit.scope.outfitIds : [];
    const name = edit.kind === "addEmotion" ? edit.name
      : project?.emotions.find((item) => item.id === edit.emotionId)?.name ?? "";
    const targetOutfit = character?.outfits.find((item) => outfitIds.includes(item.id));
    if (targetOutfit) setOutfitId(targetOutfit.id);
    const resolved = edit.scope.kind === "project"
      ? projectWideExpression(updated, name) : expressionForOutfits(updated, name, outfitIds);
    if (resolved) setEmotionId(resolved.id);
    setCandidateId("");
    setPanel("Emotion");
  }

  async function requestImage(action: "generate" | "upscale", seed?: number) {
    if (!project || !selection || busy || imageAction || bulkRunning || (action === "upscale" && !candidate)) return;
    if (token === "missing") { setModal("connection"); return; }
    setImageAction(action);
    setError("");
    setNotice((action === "upscale" ? "Upscaling " : "Generating ") + emotion?.name.toLowerCase() + "…");
    try {
      const updated = action === "upscale"
        ? await api.upscale(project.id, selection, candidate!.id)
        : await api.generate(project.id, selection, seed);
      acceptProject(updated);
      setCandidateId((previous) => previous === candidateId ? "" : previous);
      const result = updated.slots[selectedKey]?.candidates[0];
      setNotice(action === "generate" ? "Candidate saved"
        : candidate?.hasAlpha && result && !result.hasAlpha ? "Upscale saved as an opaque candidate" : "Upscaled candidate saved");
    } catch (error) {
      setNotice("");
      setError(messageFor(error));
    } finally {
      setImageAction(null);
      refreshAccountRef.current?.();
    }
  }

  async function importSprite() {
    if (!project || !selection || busy || imageAction || bulkRunning) return;
    setBusy(true);
    setError("");
    try {
      const updated = await api.importSprite(project.id, selection);
      if (updated) {
        acceptProject(updated);
        setCandidateId("");
        setNotice("PNG imported as candidate");
      }
    } catch (error) { setError(messageFor(error)); }
    finally { setBusy(false); }
  }

  async function cancel() {
    try { await api.cancel(); setNotice("Canceling…"); }
    catch (error) { setError(messageFor(error)); }
  }

  function openBulk(action: BulkAction) {
    if (!character || !project) return;
    if (action === "generate" && !character.prompt) {
      const spec = modelSpec(project.settings.model);
      if (!character.references.length || !spec.references) {
        setPanel("Character");
        setError(character.references.length
          ? spec.label + " ignores Precise References. Add an identity prompt or switch models."
          : "Add an identity prompt or Character Reference first.");
        return;
      }
    }
    setError("");
    setModal(token === "missing" ? "connection" : action === "generate" ? "bulkGenerate" : "bulkUpscale");
  }

  const offerProject = upscaleOffer ? projects.find((item) => item.id === upscaleOffer.projectId) : undefined;
  const offerIds = upscaleOffer && offerProject ? pendingUpscaleIds(offerProject, upscaleOffer.candidateIds) : [];
  const characterOfferCount = upscaleOffer && project && character
    && upscaleOffer.projectId === project.id && upscaleOffer.characterId === character.id ? offerIds.length : 0;
  const reopenUpscaleOffer = () => setUpscaleOffer((current) => current ? { ...current, open: true } : null);
  const closeUpscaleOffer = () => setUpscaleOffer((current) => current ? { ...current, open: false } : null);

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (modal || (upscaleOffer?.open && offerIds.length > 0) || panel !== "Sprite" || event.repeat || (!event.metaKey && !event.ctrlKey) || event.key !== "Enter") return;
      event.preventDefault();
      void requestImage("generate");
    };
    document.addEventListener("keydown", keydown);
    return () => document.removeEventListener("keydown", keydown);
  });

  const emptySlots = project ? slots.filter((item) => isEmptySlot(project, item)) : [];
  const canUpscale = project && character && bulkUpscaleTargets(project, character).length > 0;
  const currentIndex = selection ? slots.findIndex((item) => slotKey(item) === slotKey(selection)) : -1;
  const characterEntries = project && character ? slotsForCharacter(project, character.id) : [];
  const hasUnapproved = characterEntries.some(([, entry]) => !entry.approvedId && entry.candidates.length > 0);
  const affectedSlots = project && modal === "deleteEmotion" && emotion ? slotsForEmotion(project, emotion.id) : [];
  const expressionScope = project && emotion ? expressionScopeLabel(project, emotion) : undefined;
  const expressionCopies = project && emotion && (panel === "Emotion" || modal === "mergeEmotion")
    ? mergeableExpressions(project, emotion) : [];
  const affectedCandidates = affectedSlots.reduce((total, [, entry]) => total + entry.candidates.length, 0);
  const affectedApprovals = affectedSlots.filter(([, entry]) => !!entry.approvedId).length;
  const imageBusy = busy || !!imageAction || bulkRunning;
  function nextEmpty() {
    if (!project) return;
    const offsetSlots = [...slots.slice(currentIndex + 1), ...slots.slice(0, currentIndex + 1)];
    const next = offsetSlots.find((item) => isEmptySlot(project, item));
    if (next) chooseSlot(next, true);
    else setNotice("Every slot has a candidate");
  }

  function moveOnGrid(event: ReactKeyboardEvent, selected: Selection) {
    const grid = event.currentTarget.parentElement;
    if (!grid || !event.key.startsWith("Arrow")) return;
    const columns = getComputedStyle(grid).gridTemplateColumns.split(" ").length;
    const move: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns };
    if (!Object.hasOwn(move, event.key)) return;
    const index = slots.findIndex((item) => slotKey(item) === slotKey(selected));
    const next = slots[index + move[event.key]];
    event.preventDefault();
    if (next) chooseSlot(next, true);
  }

  return <div className="app-shell">
    <div>
      <header className={titlebarClass}>
        <span className="app-mark" aria-hidden="true">Ef</span>
        <h1>Expression Factory</h1>
        {project && <span className="title-project">{project.name}</span>}
        <div className="novelai-account">
          {token !== "missing" && accountAllowance && <AccountMeters allowance={accountAllowance} />}
          <button className="token-button" type="button" onClick={() => setModal("connection")} disabled={!api}
            aria-label="NovelAI settings"><span className={token === "missing" ? "status-dot" : "status-dot connected"} />
            {token === "missing" ? "Connect NovelAI" : "NovelAI connected"}</button>
        </div>
      </header>
      {bulk && <BulkStatus progress={bulk} stop={() => {
        void api.stopBulk().catch((error) => setError(messageFor(error)));
      }} dismiss={() => setBulk(null)}
        upscaleApproval={bulk.action === "upscale" && offerIds.length > 0
          ? { count: offerIds.length, review: reopenUpscaleOffer } : undefined} />}
    </div>
    <div className="workspace" ref={workspaceRef} data-resizing={resizingSide ?? undefined}>
      <aside className="sidebar" aria-label="Projects and cast">
        <div className="sidebar-top">
          <div className="section-line"><h2>Project</h2>
            <button type="button" className="icon-control" aria-label="New project" onClick={() => setModal("project")} disabled={!loaded || !api}>+</button>
          </div>
          {projects.length > 0 && <select aria-label="Active project" value={projectId} onChange={(event) => chooseProject(event.target.value)}>
            {projects.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>}
          {project && <button type="button" className="quiet generation-settings" onClick={() => setModal("generationSettings")}>
            Generation settings…
          </button>}
        </div>
        {project && <div className="cast">
          <div className="section-line"><h2>Cast</h2>
            <button type="button" className="icon-control" aria-label="Add character" onClick={() => setModal("character")}>+</button></div>
          <div className="cast-list">
            {project.characters.map((item) => {
              const count = approvedSprites(project, item.id).length;
              const total = item.id === character?.id ? slots.length : characterSlots(project, item).length;
              const avatar = item.references[0] ? assetURL(item.references[0].assetId, true) : null;
              return <button type="button" className="cast-item" aria-pressed={character?.id === item.id}
                onClick={() => chooseCharacter(item.id)} key={item.id}>
                <span className="avatar">{avatar ? <img alt="" src={avatar} /> : item.name.slice(0, 1).toUpperCase()}</span>
                <span><strong>{item.name}</strong><small>{count} / {total} approved</small></span>
              </button>;
            })}
          </div>
          <button type="button" className="quiet pack-settings" onClick={() => setPanel("Pack")}>Pack settings</button>
        </div>}
      </aside>
      <div
        ref={leftHandleRef}
        className="resize-handle resize-handle-left"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize character sidebar"
        aria-valuemin={columnLayout.minLeft}
        aria-valuemax={columnLayout.maxLeft}
        aria-valuenow={columnLayout.leftPx}
        tabIndex={0}
        data-active={resizingSide === "left" ? "true" : undefined}
        title="Drag to resize · Double-click to reset"
        onPointerDown={(event) => startResize("left", event)}
        onKeyDown={(event) => handleResizeKey("left", event)}
        onDoubleClick={() => resetSideRatio("left")}
      />
      <main className="work">
        {project && character ? <>
          <div className="work-top">
            <div><h2>{character.name}</h2><p>{approvedSprites(project, character.id).length} of {slots.length} approved</p></div>
            <div className="button-row">
              <button type="button" className="dropdown-trigger" popoverTarget="bulk-actions">Bulk actions</button>
              <div id="bulk-actions" className="bulk-actions" popover="auto" role="group" aria-label="Bulk actions">
                <button type="button" popoverTarget="bulk-actions" popoverTargetAction="hide"
                  onClick={() => openBulk("generate")} disabled={imageBusy || !emptySlots.length}>Generate bulk…</button>
                <button type="button" popoverTarget="bulk-actions" popoverTargetAction="hide"
                  onClick={() => openBulk("upscale")} disabled={imageBusy || !canUpscale}>Bulk upscale…</button>
                {characterOfferCount > 0 && <button type="button" popoverTarget="bulk-actions" popoverTargetAction="hide"
                  title="Reopen approval for the remaining 2× upscales from the last bulk upscale"
                  onClick={reopenUpscaleOffer}>
                  Approve {characterOfferCount} {characterOfferCount === 1 ? "upscale" : "upscales"}…
                </button>}
                <button type="button" popoverTarget="bulk-actions" popoverTargetAction="hide"
                  title="Approve the newest candidate in each slot awaiting approval across all outfits"
                  disabled={!hasUnapproved} onClick={() => {
                    void update({ kind: "approveAllCandidates", characterId: character.id })
                      .then(() => setNotice("Approved candidates for " + character.name)).catch(() => {});
                  }}>Approve all candidates</button>
                <button type="button" popoverTarget="bulk-actions" popoverTargetAction="hide" className="danger-action"
                  disabled={imageBusy || slots.length === emptySlots.length}
                  onClick={() => setModal("bulkDelete")}>Bulk delete candidates…</button>
              </div>
              <button type="button" onClick={() => setModal("export")} disabled={!approvedCount}>Export pack…</button>
            </div>
          </div>
          <div className="grid-tools button-row">
            <label className="inline-label">Preview background<select value={background}
              onChange={(event) => setBackground(event.target.value as PreviewBackground)}>
              <option value="dark">Dark</option><option value="light">Light</option><option value="checker">Checkerboard</option>
            </select></label>
            <div className="button-row">
              <button type="button" className="quiet" disabled={!slots.length} onClick={nextEmpty}>Next empty</button>
              <button type="button" onClick={() => setModal("outfit")}>+ Outfit</button>
              <button type="button" onClick={() => setModal("emotion")}>+ Expression</button>
            </div>
          </div>
          {!slots.length && <p className="muted empty-expressions">Add an expression to start building sprites.</p>}
          <div className="outfit-rows">
            {character.outfits.map((variant) => <section className="outfit-row" key={variant.id}>
              <div className="outfit-heading"><h3>{variant.name}</h3><span />
                <button type="button" className="quiet" onClick={() => { setOutfitId(variant.id); setPanel("Outfit"); }}>Edit outfit</button>
              </div>
              <div className="expression-grid">
                {emotionsForOutfit(project, variant.id).map((expression) => {
                  const selected = { characterId: character.id, outfitId: variant.id, emotionId: expression.id };
                  const key = slotKey(selected);
                  const entry = project.slots[key];
                  const artwork = entry?.candidates.find((item) => item.id === entry.approvedId) ?? entry?.candidates[0];
                  const state = entry?.approvedId ? "Approved" : artwork ? "Candidate" : "Empty";
                  const id = tileId(selected);
                  return <div key={key} className="sprite-tile" data-selected={key === selectedKey}
                    onKeyDown={(event) => moveOnGrid(event, selected)}>
                    {artwork && <ThumbnailPreview candidate={artwork} background={background} frame="sprite-art"
                      label={"Preview " + expression.name + " for " + variant.name}
                      open={(trigger) => setModal({ selection: selected, candidateId: artwork.id, trigger })} />}
                    <button type="button" id={id} className="sprite-select"
                      aria-label={variant.name + ", " + expression.name + ", " + state}
                      aria-describedby={artwork ? id + "-size" : undefined}
                      aria-pressed={key === selectedKey} onClick={() => chooseSlot(selected)}>
                      {!artwork && <span className={"sprite-art " + background} style={emptyPreview}>
                        <span className="empty-mark" aria-hidden="true">+</span>
                      </span>}
                      <span className="sprite-label">
                        <strong title={expression.name}>{expression.name}</strong>
                        <span className="sprite-meta">
                          <small data-state={state}>{state}</small>
                          {artwork && <small id={id + "-size"}>{pixelSize(artwork)}</small>}
                        </span>
                      </span>
                    </button>
                  </div>;
                })}
              </div>
            </section>)}
          </div>
        </> : <div className="welcome">
          <div className="welcome-mark" aria-hidden="true"><i /><i /><i /><i /></div>
          <h2>{!loaded ? "Opening your library…" : project ? "Add your first character" : "Create an expression pack"}</h2>
          {loaded && <p>{project ? "Start with an identity prompt, a reference image, or both." : "Build a cast, give each character outfits, and approve sprites for Lumiverse."}</p>}
          {loaded && <button className="primary" type="button" disabled={!api}
            onClick={() => setModal(project ? "character" : "project")}>{project ? "Add character" : "New project"}</button>}
        </div>}
      </main>
      {project && (character || panel === "Pack") && <>
        <div
          ref={rightHandleRef}
          className="resize-handle resize-handle-right"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize inspector sidebar"
          aria-valuemin={columnLayout.minRight}
          aria-valuemax={columnLayout.maxRight}
          aria-valuenow={columnLayout.rightPx}
          tabIndex={0}
          data-active={resizingSide === "right" ? "true" : undefined}
          title="Drag to resize · Double-click to reset"
          onPointerDown={(event) => startResize("right", event)}
          onKeyDown={(event) => handleResizeKey("right", event)}
          onDoubleClick={() => resetSideRatio("right")}
        />
        <aside className="inspector" aria-label="Sprite inspector">
        {character && <nav className="inspector-tabs" aria-label="Inspector panels">
          {PANELS.map((tab) => <button key={tab} type="button" aria-pressed={tab === panel}
            disabled={!selection && (tab === "Sprite" || tab === "Emotion")}
            onClick={() => setPanel(tab)}>{tab}</button>)}
        </nav>}
        {panel === "Sprite" && selection && <SpriteInspector project={project} selection={selection} candidate={candidate}
          update={update} generate={(seed) => void requestImage("generate", seed)}
          importSprite={() => void importSprite()} cancel={() => void cancel()}
          imageAction={imageAction} busy={busy} bulkRunning={bulkRunning} needsToken={token === "missing"}
          deleteCandidate={() => setModal("deleteCandidate")} allowance={accountAllowance}
          upscale={() => void requestImage("upscale")} history={slot?.candidates.length ? <section className="history">
            <h3>Candidates · {emotion?.name}</h3>
            <div className="history-list" key={selectedKey}>{slot.candidates.map((item, index) => {
              const caption = item.id === slot.approvedId ? "Approved" : item.upscaledFrom ? "2× upscale"
                : item.recipe ? "Seed " + item.recipe.settings.seed : "Imported";
              const name = "candidate " + (slot.candidates.length - index) + ", " + caption;
              return <div className="history-item" key={item.id} data-selected={item.id === candidate?.id}>
                <ThumbnailPreview candidate={item} background={background} frame="history-image"
                  label={"Preview " + name} open={(trigger) => setModal({ selection, candidateId: item.id, trigger })} />
                <button type="button" className="history-select" aria-pressed={item.id === candidate?.id}
                  onClick={(event) => {
                    setCandidateId(item.id);
                    event.currentTarget.closest(".history-item")?.scrollIntoView({ block: "nearest", inline: "nearest" });
                  }} aria-label={"Select " + name}
                  title={"Select · " + pixelSize(item)}>{caption}</button>
              </div>;
            })}</div>
          </section> : null} />}
        {panel === "Character" && character && <IdentityForm key={character.id} panel={panel} item={character} api={api}
          characterId={character.id} model={project.settings.model} update={update} />}
        {panel === "Outfit" && outfit && character && <IdentityForm key={outfit.id} panel={panel} item={outfit} api={api}
          characterId={character.id} model={project.settings.model} update={update} />}
        {panel === "Emotion" && emotion && character && <IdentityForm key={emotion.id} panel={panel} item={emotion} api={api}
          characterId={character.id} model={project.settings.model} update={update} expressionScope={expressionScope}
          mergeAction={expressionCopies.length ? { disabled: imageBusy, run: () => setModal("mergeEmotion") } : undefined}
          deleteAction={{ label: "Delete expression…", disabled: imageBusy, run: () => setModal("deleteEmotion") }} />}
        {panel === "Pack" && <PackForm key={project.id} project={project} api={api} update={update} />}
      </aside>
      </>}
    </div>
    <footer className="status-bar">
      {error ? <span role="alert" className="form-error">{error}</span> :
        <span role="status">{notice || (project ? approvedCount + " approved in project" : "Local library")}</span>}
      <span>{project ? modelSpec(project.settings.model).label : "NovelAI Diffusion"}</span>
    </footer>
    {typeof modal === "string" && ["project", "character", "outfit"].includes(modal) && <NameDialog
      title={{ project: "New project", character: "Add character", outfit: "Add outfit" }[
        modal as "project" | "character" | "outfit"]}
      close={() => setModal(null)} save={createNamed} />}
    {modal === "emotion" && project && character && outfit && <AddExpressionDialog
      project={project} character={character} outfitId={outfit.id}
      close={() => setModal(null)} save={addExpression} />}
    {modal === "connection" && <ConnectionDialog api={api} status={token} onStatus={(status) => {
      setToken(status);
      setAccountAllowance(null);
      setConnectionVersion((version) => version + 1);
    }} close={() => setModal(null)} />}
    {modal === "export" && project && <ExportDialog api={api} project={project} characterId={character?.id}
      close={() => setModal(null)} notice={setNotice} />}
    {modal === "generationSettings" && project && <GenerationSettingsDialog settings={project.settings} allowance={accountAllowance}
      close={() => setModal(null)} save={async (settings) => {
        await update({ kind: "settings", settings });
        setNotice("Saved project generation defaults");
      }} />}
    {(modal === "bulkGenerate" || modal === "bulkUpscale") && project && character && <BulkDialog
      project={project} character={character} action={modal === "bulkGenerate" ? "generate" : "upscale"}
      close={() => setModal(null)} start={async (outfitIds, quotedAnlas) => {
        if (modal === "bulkGenerate") await api.generateBulk(project.id, character.id, outfitIds);
        else {
          // Arm before the run starts: its first saved upscale can arrive before this call resolves.
          upscaleRun.current = { projectId: project.id, characterId: character.id, characterName: character.name, latest: null,
            sources: new Set(bulkUpscaleTargets(project, character, outfitIds).map(({ source }) => source.id)) };
          try { await api.upscaleBulk(project.id, character.id, outfitIds, quotedAnlas); }
          catch (error) { upscaleRun.current = null; throw error; }
        }
        setNotice("");
      }} />}
    {modal === "deleteCandidate" && project && selection && candidate && <DeleteDialog
      title={candidate.id === slot?.approvedId ? "Delete approved sprite?" : "Delete candidate?"}
      close={() => setModal(null)} remove={async () => {
        acceptProject(await api.deleteCandidate(project.id, selection, candidate.id));
        setCandidateId("");
        setError("");
        setNotice("Candidate deleted");
      }}>
      <p className="muted">{candidate.id === slot?.approvedId
        ? "This sprite will be removed from the project and future exports."
        : "This image will be removed from the expression’s candidate history."}</p>
    </DeleteDialog>}
    {modal === "bulkDelete" && project && character && <BulkDeleteDialog project={project} character={character}
      close={() => setModal(null)} remove={async (outfitIds) => {
        acceptProject(await api.clearCandidates(project.id, character.id, outfitIds));
        setCandidateId("");
        setError("");
        setNotice(outfitIds.length ? "Deleted candidates from the selected outfits" : "Deleted candidates for " + character.name);
      }} />}
    {modal === "mergeEmotion" && project && emotion && expressionCopies.length > 0 && <MergeExpressionDialog
      project={project} expression={emotion} copies={expressionCopies} close={() => setModal(null)}
      merge={async (duplicateId, useDuplicatePrompt) => {
        await update({ kind: "mergeEmotion", id: emotion.id, duplicateId, useDuplicatePrompt });
        setPanel("Sprite");
        setNotice("Merged expressions for " + emotion.name);
      }} />}
    {modal === "deleteEmotion" && project && character && outfit && emotion && <DeleteDialog
      title={"Delete " + emotion.name + "?"} close={() => setModal(null)} remove={async () => {
        const updated = await api.deleteEmotion(project.id, emotion.id);
        acceptProject(updated);
        const remaining = characterSlots(updated, character);
        const next = remaining.find((item) => item.outfitId === outfit.id) ?? remaining[0];
        if (next) chooseSlot(next);
        else setPanel("Character");
        setError("");
        setNotice(emotion.name + " deleted");
      }}>
      <p className="muted">This removes the expression from {expressionScope}.</p>
      {affectedCandidates > 0 && <p className="muted">
        {affectedCandidates} {affectedCandidates === 1 ? "image" : "images"} will be deleted
        {affectedApprovals ? " (including " + affectedApprovals + " approved for export)" : ""}.
      </p>}
    </DeleteDialog>}
    {upscaleOffer?.open && offerIds.length > 0 && <ApproveUpscalesDialog
      characterName={upscaleOffer.characterName}
      count={offerIds.length}
      savedCount={upscaleOffer.candidateIds.length}
      close={closeUpscaleOffer}
      approve={async () => {
        const { projectId, characterName } = upscaleOffer;
        const candidateIds = offerIds;
        acceptProject(await api.edit(projectId, { kind: "approveCandidates", candidateIds }));
        setUpscaleOffer(null);
        setNotice("Approved " + candidateIds.length + (candidateIds.length === 1 ? " upscaled candidate" : " upscaled candidates")
          + " for " + characterName);
      }} />}
    {project && modal && typeof modal === "object" &&
      <CandidatePreview project={project} target={modal} background={background} close={() => setModal(null)} />}
  </div>;
}
