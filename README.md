# Expression Factory

A local desktop workspace for creating expression sprites with NovelAI Diffusion V5 or V4.5 and exporting them for Lumiverse.

![Expression Factory showing a project's expression grid, inspector and candidate history](demo1.png)

## macOS (M-series) notice

> [!NOTE]
> The released macOS builds are unsigned. On an M-series Mac, a downloaded build reports **"Expression Factory" is damaged and can't be opened**. The app is intact — Gatekeeper rejects it because it carries no Developer ID signature.
>
> Drag the app to `/Applications`, then clear the quarantine flag once:
>
> ```sh
> xattr -dr com.apple.quarantine "/Applications/Expression Factory.app"
> ```
>
> Open the app normally afterwards. If you keep it somewhere other than `/Applications`, point the command at that path.

## Run it

Use Node.js 24.12 or newer.

```sh
npm install
npm start
```

Open **Connect NovelAI** in the title bar and paste your Persistent API Token into the app. **Verify token** checks the account without generating an image. The app uses the system’s secure storage when available and can otherwise keep the token for the current session.

When connected, the title bar displays your Anlas balance (hover for the subscription vs. purchased breakdown) and, for active Opus subscriptions, remaining V5 usage and any Extra Usage (hover for the refill rate when available). Both refresh automatically after each generation or upscale, on window focus, and every 60 seconds while visible. NovelAI does not reject V5 generations when that usage runs out — they silently start costing Anlas — so the badge reports **V5 limit reached** and points you toward V4.5. Eligible V4.5 generations are included with Opus; check the estimate before generating.

## Create a pack

1. Create a project and add a character. Set an identity prompt, one or more Character References, or both.
2. Keep the no-prompt **Default** outfit for the baseline, or add outfits with optional prompts and Outfit References (one or more on V5). The shared framing defaults to a full-body sprite with hands and feet in frame. Edit it under **Pack**, where you can also set a Style Reference and Undesired Content.
3. Each outfit starts with SillyTavern’s 28 classifier labels plus **Ready to fight**. **+ Expression** adds an expression for one outfit of the selected character, defaulting to the outfit you have selected; the new expression stays scoped to that character and outfit. Pick an existing custom expression from the dropdown to reuse it — the same character shares its prompt across outfits, another character gets its own copy. Tick **Whole project** to share an expression with every outfit instead: a new name creates a project-wide expression, and picking an existing one shares that expression and its prompt with every character. Under **Emotion**, you can edit the prompt or merge existing copies and choose which prompt to keep.
4. Use **Generation settings…** in the project sidebar to set the model, resolution, steps, CFG guidance, sampler, seed, and transparency for individual generations and bulk runs. New projects start with V5 Curated, 832 × 1216, 28 steps, CFG 7, Euler Ancestral, and transparency on. Leave the seed blank for a random seed on each generation. **Generate candidate** shows an Anlas estimate, and you can also import an existing PNG.
   **V5 Full · Medium** uses fixed 14-step settings and ignores all Precise References.
   The model dropdown also offers **V4.5 Full** and **V4.5 Curated**, the fallback for an exhausted Opus V5 usage limit. V4.5 has no alpha-capable VAE, so the transparency option is hidden and its sprites come back opaque; it also ignores Outfit References, caps reference strength at 1, and downgrades “Prefer same outfit” to a plain character reference. Character (including multiple) and Style References still apply, padded onto NovelAI’s three fixed reference canvases.
5. Click an image in the grid or candidate history to open its preview. The preview shows the approved sprite alongside a candidate when both are available. Scroll over the image or use the zoom buttons to inspect details, drag to pan, and **Fit** to return to the whole sprite. Use the label under a candidate thumbnail to select it for approval or **Upscale 2×**. The upscale saves a separate candidate with twice the width and height.
6. Export a portable ZIP, a ZIP for one Lumiverse expression group or outfit, or an updated copy of an existing Lumiverse CHARX. Portable filenames use lowercase character, outfit, and emotion components, such as `mira_vale-academy-joy.png`.

The optional negative prompts under **Character**, **Outfit**, and **Emotion** are combined with the pack’s **Undesired Content** for every model except V5 Full · Medium, which uses NovelAI’s fixed preset.

Navigate slots with the arrow keys, use **Next empty** to skip completed work, and press **Cmd/Ctrl+Enter** to generate for the selected slot. Saved candidates retain the model, effective prompt, settings, seed, and reference IDs.

Choose **Bulk actions → Generate bulk…** to fill the selected character's empty slots in grid order. Check one or more outfits to limit the queue, or leave the selection empty to include all outfits. The confirmation shows the estimated total before Opus allowance.

**Bulk actions → Bulk upscale…** uses the same outfit picker. It upscales the approved sprite, or the newest original in slots awaiting approval, and skips originals with a saved upscale. Review the Anlas total before starting. Each 2× result is saved as a separate candidate for approval.

Both actions save one result before requesting the next. **Stop after current** finishes the active image. If a request fails, the queue stops and a new run picks up the remaining eligible images.

**Bulk actions → Approve all candidates** picks the newest candidate in each slot awaiting approval across all outfits. Existing approvals and alternate candidates stay in the pack. **Bulk delete candidates…** empties image slots for the checked outfits. Leave the selection empty to include all outfits for the selected character. The confirmation counts the images and approvals the app will remove.

## Development

```sh
npm run typecheck
npm test
npm run build
```
