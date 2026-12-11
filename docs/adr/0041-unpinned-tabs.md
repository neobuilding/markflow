# ADR-0041: VS Code-style unpinned tabs

- **Status:** Accepted
- **Decided:** 2026-11-23
- **Amended:** 2026-12-11 (F16: opening a workspace no longer creates a first-document tab; explicit single-file input opens every named file. F17: the "preview tab" domain term is renamed "unpinned tab" to avoid colliding with the Markdown preview pane.)
- **Amended:** 2026-12-12 (decision 8: "named file" is decided by the main handler's `explicitFiles` list, not by the root resolution note — a named file always contributes its parent directory, so the directory list cannot tell "open this file" from "open this folder".)
- **Related:** ADR-0040, ADR-0042

## Context

ADR-0040 gave every opened document its own tab. A single click in the sidebar now creates a permanent tab, so browsing a workspace accumulates tabs even when the user only wanted to look at a file. VS Code separates two states that are both casually called “pinned”: `unpinned`/`pinned` (a replaceable unpinned tab per editor group) and `sticky` (the separate UI Pin feature). Only the first is needed here.

VS Code source: `editorGroupModel.ts:212-214` keeps one unpinned editor per group; `workbench.contribution.ts:331-334` documents that the next unpinned open replaces it; `listService.ts:718-734,737-755` makes single click unpinned and double click/Enter pinned; `editorGroupView.ts:861-864,1202-1208` pins dirty editors and applies the `pinned` option; `multiEditorTabsControl.ts:1838-1844` italicizes unpinned labels.

## Decision

1. The domain terms are **unpinned tab** and **pinned tab**. User-facing Chinese uses **未固定 / 固定** and English uses **unpinned / pinned**; “临时”, “预览标签页”, “preview tab” (reserved for the Markdown preview pane), “locked”, and VS Code's separate UI Pin/sticky are avoided. The UI word `Pin` here means only “make this tab pinned”.
2. Each window keeps exactly one unpinned slot (`unpinnedTabId`). A tab is unpinned iff its id equals that slot; pinned state is derived, not stored per tab.
3. Sidebar file single click and search-result click open unpinned; double click / middle click / Enter opens pinned. Command-palette document picks are pinned. Links in the rendered Markdown preview, `app:reveal-file`, and the `open here (keep workspace)` external-file choice open the target unpinned **without pinning the source** (see _Link semantics_ below). Creating a new/dirty document opens pinned.
4. Dirty transition (body or title), tab double click, `Pin`, in-window reorder, cross-window move and detach pin the affected tab. Opening a document that is already open in pinned mode activates it; opening the current unpinned tab again only activates it. Activating another pinned tab does not change the unpinned slot.
5. A new unpinned open replaces the old unpinned tab. Dirty editors are pinned before replacement, so an automatically replaced unpinned tab is clean. A link from the unpinned tab reuses the **same tab id** (`replaceDocument` + `updateTab`); navigation history is one global stack (ADR-0042), so no per-tab stack is disposed and the global cursor survives. No reopen-history feature is introduced.
6. Closing the unpinned tab clears the slot; closing a pinned tab does not. Workspace switches preserve the unpinned state of kept tabs and clear the slot if the unpinned tab closes. Cross-window move/detach always pins the target; the new window has no unpinned slot.
7. Visible tab labels contain only the document title and use italics for unpinned tabs; tooltips/ARIA append a short localized `（未固定） / (unpinned)` qualifier; the context menu action is `固定 / Pin`. There are no persisted unpinned-tab settings; VS Code's defaults above are fixed behavior.
8. **Opening a workspace is not a document open.** A directory or common-ancestor open imports files into the sidebar and creates no tab; a no-tab workspace switch likewise creates no tab. Only explicitly named single-file input (OS association, menu Open File, drop, cross-root Save As) opens documents: every named file is opened in order, all but the last pinned, the last unpinned. An explicit `targetPath` / `pathToKeep` on switch is such a named input and always opens its tab. "Named" is decided by the main handler, which reports the selected Markdown files separately (`files:resolve-paths` → `explicitFiles`): a named file always contributes its parent directory, so the directory list alone cannot distinguish "open this file" from "open this folder", and keying the rule on the resolved root opened no document at all.

### Link semantics

Rendered Markdown preview links are **not** code navigation. When a link target is opened unpinned:

- If the active tab is the current unpinned slot, that tab is **reused in place** (`replaceDocument` + `updateTab`, same tab id) — the source is not pinned first.
- If the active tab is pinned, it stays open and a new unpinned tab is created for the target.
- If the target document is already open (unpinned or pinned), it is activated, the unpinned slot does not move, and a global history entry records the navigation (ADR-0042 §3) so Back returns to the source.

The same rule applies to `app:reveal-file` and the `open here (keep workspace)` external-file choice. A dirty source is already pinned by decision 4, so it can never be silently replaced.

VS Code's `openCodeEditor` (Go to Definition and other code navigation) _does_ pin the source before opening the target unpinned; that behavior belongs to a code-navigation surface only. MarkFlow has no such surface today. VS Code's rendered Markdown preview links instead go through `vscode.open(uri, { selection, viewColumn })` / direct `openEditor`, which does not pin the source — this is the model followed here.

## Consequences

- A window has at most one unpinned tab; all other tabs are pinned. Merely opening a workspace leaves zero tabs; the first user-initiated document click is unpinned.
- Following a rendered Markdown link from an unpinned tab reuses that tab; following it from a pinned tab adds a new unpinned tab. Links never pin their source (unlike VS Code code navigation), and each navigation is recorded in the global position history (ADR-0042).
- Tab rendering uses italic + localized tooltip/ARIA and exposes `固定 / Pin` only for the unpinned tab; sticky/UI Pin commands remain absent.
- ADR-0040 is amended: its per-tab state/handoff rules remain, but opening behavior follows ADR-0041, and transfer targets are always pinned.
- Tests follow the project pyramid: the slot state machine, open-mode decisions, and pin triggers get unit tests; Tab/TabBar rendering and keyboard/mouse affordances get component tests; only the user-visible sidebar single/double click, Enter, replacement, and cross-window result get e2e coverage.
