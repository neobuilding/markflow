# ADR-0029: Read-only is the default — and the edit/read-only toggle states the _active_ mode

MarkFlow opens documents in **read-only** mode by default, and each tab keeps its own edit mode
when the active tab changes (ADR-0040 §3, ADR-0029 §6). The default is a deliberate safety
constraint (you cannot accidentally overwrite a file you only meant to read); per-tab retention is
what makes the multi-tab model usable. This ADR pins down the _toggle's visual semantics_, fixes a
latent inverted-label bug found during the Q1 review, and records the §6 amendment that retired the
single-file-era force-read-only-on-switch rule.

- **Status:** Accepted
- **Decided:** 2026-11-03
- **Amended:** 2026-12-17 (§6: per-tab edit mode supersedes force-read-only-on-document-switch)
- **Supersedes:** nothing
- **Reverses:** nothing (§6 reverses R-a's force-reset clause only)
- **Amends:** `src/renderer/src/components/editor/EditorPaneBar.tsx` (readonly action + render)
- **Related:** ADR-0024 (read-only default as a safety constraint), ADR-0040 (tabs own drafts and
  edit mode)

---

## 1. Requirement

| #   | Requirement                                                                                                                            |
| --- | -------------------------------------------------------------------------------------------------------------------------------------- |
| R-a | Default read-only stays; each tab keeps its own edit mode across switches (§6, ADR-0040 §3). The dirty guard added in §5 is unchanged. |
| R-b | The toggle's _icon and pressed state_ must read intuitively: the **active / editing** mode is the highlighted one.                     |
| R-c | The accessible name (aria-label) states the **current** mode; the tooltip states the **action**.                                       |
| R-d | Fix the previously inverted label: an editable document must not be announced as "只读" by its name.                                   |

---

## 2. Evidence

- The previous code set `icon: editable ? Lock : PenLine` and `label: editable ? t('editor.readOnly') :
t('editor.edit')` — i.e. an _editable_ document rendered a **lock** and was named **"只读"**. That is
  the opposite of the intent and was the source of the user's "笔+按下 / 锁+未按" complaint.
- Industry convention (Material, Fluent, Apple HIG for toggles / segmented controls / tabs) is
  consistent: **highlight the currently-active mode**, not the passive/safe one. In the
  read-only ↔ edit pair, **edit is the active mode**; read-only is the resting/safe state. So edit
  should be the pressed/highlighted state.

---

## 3. Decision

The semantics are:

- `aria-pressed = editable` → edit mode is "pressed" (highlighted), read-only is "released" (plain).
- icon: `editable ? PenLine : Lock` → read-only shows a **dim lock**, edit shows a **highlighted pen**.
- `aria-label` = current mode (`editor.edit` / `editor.readOnly`) — **fixed** to no longer invert.
- tooltip (`hint`) = action (`editor.switchReadOnly` / `editor.switchEdit`) — unchanged.

Net effect: by default (read-only) the user sees a **dim lock, not highlighted**, which also resolves
the original "why is it always highlighted" complaint. One click → highlighted pen = editing.

Only the _presentation_ of the existing toggle changed here. The default-read-only safety
constraint stands; the force-reset-on-document-switch rule that coexisted with it was later removed
by §6 when tabs made it obsolete.

---

## 4. Consequences

- The toggle now reads correctly to both sighted and screen-reader users; the inverted-label bug is
  closed.
- Read-only is no longer visually "loud" by default — appropriate for a safe resting state.
- Behaviour (what the button _does_) is unchanged by **this presentation fix**. §5 later added a
  dirty-only guard, and §6 moved edit mode from a global flag to per-tab state; the icon/label/
  pressed rules above still hold verbatim in both.

## 5. Amendment (2026-11-22): leaving edit mode with unsaved edits

The presentation rules above are final. One behavioural case was added afterwards: when the active
document is dirty, clicking the toggle to leave **edit → read-only** now runs the same app-modal
two-state prompt used by document switches (`app.unsavedSwitchReadOnly`, with `app.confirmDiscard`
/ `app.confirmKeep`). Choosing "keep editing" leaves the mode and the draft untouched and restores
editor focus. Choosing "discard" clears the unsaved buffer, switches to read-only, and requests the
existing `documents:reload` transaction so the editor shows the latest on-disk bytes rather than the
discarded draft. A memory-only draft has no file to reload; discarding it closes the draft.

The guard lives in the store's `toggleEditable` — the single entry the bar calls — not in the
component, so every caller gets it. This amends R-a's "behaviour unchanged" **only** for the dirty
case; the default read-only state and (at the time) force-read-only-on-document-switch were untouched.
§6 later removed that switch rule. Rationale:
the user is leaving the editing surface, which is a discard decision even though the document
stays open; a two-state prompt matches every other unsaved path (ADR-0009) without inventing a
third "save?" state the app has never had.

Leaving edit mode also ends the editor's **editing session** (ADR-0033 §1): `MarkdownEditor` rotates
the session when the store's `editable` flips to false. A 400ms preview echo queued from the
discarded draft is therefore dropped instead of landing after the reload, re-dirtying the freshly
loaded document and restoring the discarded text. This closed a load-dependent e2e failure in
`readonly-discard-reload.e2e.spec.ts`; the flush-on-unmount path for view changes is unchanged.

## 6. Amendment (2026-12-17): per-tab edit mode supersedes force-read-only-on-switch

R-a's force-read-only-on-document-switch belongs to the single-open-file era: switching documents
used to CLOSE the current file, so any unsaved text had to be discarded and the editing session
ended. ADR-0040 replaced that with one tab per document and constant-time activation; switching
tabs no longer closes or touches the outgoing tab's draft (§3 decision 2). Keeping the old reset
therefore silently dropped a user's edit mode on reactivation, without ever asking them to leave it.

Decision:

- **Read-only by default remains.** A document that has never been edited in its tab opens read-only.
- **Edit mode belongs to the tab** (`Tab.editable`, ADR-0040 §3) and is mirrored into
  `useUIStore.editable` on activation. Switching away and back restores each tab's own mode.
- `toggleEditable` writes the mode to BOTH the UI mirror and the active tab; `setEditable` remains a
  pure mirror write for the activation path. Replacing a tab's document (unpinned link/history reuse)
  is a DIFFERENT document in that slot and starts read-only; it never inherits the outgoing mode.
- Leaving edit mode on a dirty document is still the §5 discard decision. For a memory-only draft
  the discard closes its tab through the tab-aware close path, so no stale editable tab survives.

This reverses R-a's force-reset clause only. The toggle presentation rules (R-b–R-d), the §5 dirty
discard guard and the default-read-only safety constraint stay in force. Locks: `store/tabs.test.ts`
(per-tab edit mode), `store/ui.test.tsx` (discard/reuse paths), `lib/documentNavigation.test.ts`
(reuse paths), and `e2e/app/document-tabs.e2e.spec.ts` (real round trip).
