# ADR-0043: Test layer ownership and observable e2e assertions

- **Status:** Accepted
- **Decided:** 2026-11-25
- **Related:** ADR-0033, ADR-0034, ADR-0035, ADR-0036, ADR-0040 §4.2, ADR-0041, ADR-0042.
- **Note:** gitignored planning documents are intentionally not cited here.

## Context

An end-to-end audit of the 59 Playwright specs found two recurring, independently verified defects:

1. Some specs assert internal implementation values (`__uiStore.getState()`, `__tabs.getState()`, helper functions returning those values, `window.api.*`, injected probes) instead of a result a user or a system boundary can observe. The value can be read through a variable, a same-file helper or a probe, so a text search for `expect(__uiStore…)` misses most cases.
2. Some specs trigger the behaviour under test through an internal hook (`setTheme`, `setLanguage`, `setDirty`, `documents.saveAs`, …) even though a real UI gesture exists. Conversely, most internal-hook uses are only arrange, and treating every one of them as a bypass would be wrong.

The same audit found documentation drift: ADR-0004 and CONTRIBUTING described the coverage gate in terms of `vitest.include` and excluded the Electron main process wholesale, while `vitest.config.ts` derives the gate from `coverage.include - coverage.exclude` and includes several main-process modules. `docs/agents/testing.md` had no vocabulary for these two defects.

## Decision

### Terms

- **User-visible assertion** — an assertion about an observable user or system result: accessible role/name/selected/checked, visible text, computed style, a native menu entry, a native dialog answer, clipboard content, a real file, process exit.
- **Implementation-shaped assertion** — an assertion whose target is an internal implementation value. A bare `getState()` is not a token; qualified chains such as `__uiStore.getState().activeDocumentId` are.
- **Layer ownership** — put the assertion at the lowest layer that can reliably fail and whose seam is the real boundary of the risk. Wiring between components/processes, real external systems, system boundaries, business-critical journeys, required environment combinations and non-functional properties keep a higher-layer lock. ADR-0033 lists two independent groups of behaviours with independent locks; unit coverage does not settle where an e2e case belongs.
- **Low-level lock** — the unit/component test that takes over a behaviour claim moved down from e2e, with its own mutation record.
- **Migration map** — the living per-row inventory with old assertion, new observable assertion, low-level lock, mutation ID and status (`pending` / `done` / `kept-at-e2e` / `removed` / `blocked-diagnosis`).
- **Assertion boundary exception** — an e2e assertion whose target is not DOM because the target itself is a system boundary, or a narrowly approved interface for which a normal DOM assertion cannot express the claim. It is a category **plus** a per-finding approval, never a file-wide exemption.
- **ACT exception** — an internal hook, bridge call or native API that triggers the behaviour because no real UI path exists, or because the call itself is the boundary. Marked in-line by category.
- **arrange hook marker** — an internal hook used only to prepare a deterministic fixture. It is not a boundary exception, requires no five-field record and must never be the value an `expect` reads.
- **Business combination matrix** — semantic requirement dimensions only (`pinned/preview`, `clean/dirty`, `Cancel/Discard`, …). Viewport/OS/language are named environments, not matrix dimensions.

The authoritative definitions of these terms live in `docs/agents/testing.md`; the list above summarises the glossary for this decision.

### Assertion boundary categories

`e2e/guards/boundary-categories.ts` is the single executable source for `BOUNDARY_CATEGORIES`, `ACT_EXCEPTION_CATEGORIES` and `APPROVED_FINDINGS`. The table below is a human-readable explanation of that file; a change to either must update both.

| Category id              | kind               | Allowed target                                                                  | Must also satisfy                                                                                                                                                                                 |
| ------------------------ | ------------------ | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `preload-bridge-surface` | `system-boundary`  | `window.api.*` existence and return shape                                       | The bridge itself is the subject; a low-level preload test exists.                                                                                                                                |
| `native-menu-state`      | `system-boundary`  | Electron menu item label/type/checked/accelerator                               | Playwright cannot read an OS menu; assert a visible UI result too, unless the OS menu label/state is itself the subject and no DOM proxy exists (record that in the approval's review condition). |
| `native-dialog-response` | `system-boundary`  | Native confirm auto-answer record; `BrowserWindow.close()`-driven close handler | Call records are never the only assertion; a visible follow-up result is asserted too.                                                                                                            |
| `clipboard-payload`      | `system-boundary`  | Real system clipboard text/image/SVG                                            | Read through the shared helper, never a test-injected probe.                                                                                                                                      |
| `cross-window-handoff`   | `system-boundary`  | Handoff token/ACK bridge result                                                 | Only when no DOM proxy exists; DOM is preferred.                                                                                                                                                  |
| `render-probe`           | `narrow-exemption` | A test-injected probe that reads rendered DOM/computed style/image              | Per-finding approval with a reason why a DOM locator is insufficient; never reads application store.                                                                                              |
| `storage-contract`       | `narrow-exemption` | Browser persistence key presence/absence                                        | At most one e2e proves the post-restart default; business state is not read from storage.                                                                                                         |
| `perf-residue-contract`  | `system-boundary`  | perf/residue gate metrics and temp residue                                      | Consistent with ADR-0035/0036; unchanged here.                                                                                                                                                    |

A category alone never permits an assertion. Each approval in `APPROVED_FINDINGS` carries `file`, `testTitle`, `target`, `category`, `owner` and `reviewCondition`; `target` is the whitespace-normalised qualified chain. Once the full scan is enabled, an approval that matches no finding is itself an offender.

### ACT exception categories

`// e2e-act-exception: <CATEGORY>: <reason>` sits on the line immediately above the first line of the statement containing the call. Multi-line calls are marked once at the statement start; multiple calls are marked individually. A test-level comment is never accepted.

| Category id               | Allowed trigger                                                      | Why it is a boundary                                                            | Required low-level lock                                          |
| ------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `native-menu-api`         | `Menu.getApplicationMenu()?.getMenuItemById(…).click()`; `menu.set*` | Playwright cannot click an OS menu or drive renderer-side menu state sync       | Menu registration/accelerator/state unit tests                   |
| `native-dialog-response`  | confirm-spy auto-answer; `BrowserWindow.close()` / `win.close()`     | OS dialog buttons and the close handler are not DOM-drivable                    | Close/decision unit test plus a visible-result e2e               |
| `os-file-open-event`      | `webContents.send('app:open-paths', paths)`                          | Playwright cannot drive the OS file-open dialog/event                           | open-paths IPC handler unit test plus a visible-result e2e       |
| `system-clipboard`        | `clipboard.writeImage` / `writeSvg` to the real clipboard            | System clipboard boundary                                                       | Preload contract unit test plus a real read-back assertion       |
| `native-print-dialog`     | `setPrinting`; `export.print()` stub                                 | No UI switch drives the print transaction                                       | Export/print state-machine unit test                             |
| `cross-window-html5-drag` | `beginDrag()` + `moveToWindow()`                                     | ADR-0040 §4.2: Playwright cannot reliably drive native cross-window HTML5 drags | Component pointer-timing test plus real cross-window IPC/ACK e2e |
| `process-quit`            | `app.quit()`                                                         | Process-exit boundary                                                           | Lifecycle unit test                                              |

Arrange-only calls use `// e2e-arrange-hook: <reason>` instead. They are not boundary exceptions and do not enter any `expect`. The marker is load-bearing for both guards: the ACT guard accepts the call as arrange, and the assertion scanner drops the marked statement from the value transit, so an arranging helper that touches the store or the bridge cannot turn every assertion that passes through it into an implementation-shaped assertion.

### Layer ownership

1. **Unit (Vitest)** — pure logic, state machines, protocol codecs and decision logic; 100% per-file gate over `coverage.include - coverage.exclude`.
2. **Component (jsdom + React Testing Library)** — rendering, visibility, keyboard/pointer reachability, ARIA and tab/menu/button interaction. Behaviour guard only, outside the coverage gate.
3. **e2e (Playwright)** — real Electron windows, IPC, filesystem, multi-window, native boundaries and business-critical journeys; assertions are user-visible or approved boundary findings.
4. **Contract guard (Vitest)** — repository conventions provenance outside the asserted file; exported pure logic, non-vacuous collections, mutation evidence.
5. **arrange / act / assert** — arrange may use marked internal hooks; ACT drives a real UI path when one exists; assert observes the user/system boundary.

Each e2e migration is a closed loop: semantic matrix (high-risk rows first) → old assertion → low-level lock → mutation red/green (or the recorded no-red diagnosis) → new observable assertion → green spec → row status. An e2e case is never deleted before its low-level lock exists; when a mutation stays green, record the exact sentence "this scenario did not reach the failure path in that run" and either keep the higher-layer case or remove it as duplicate/unverifiable/dead behaviour.

### Guards and matrix

`e2e/guards/e2e-observable-assertions.ts` exports `findInternalStateAssertions(source, filename)` and `isApprovedBoundary(...)`. It strips comments/strings, balances delimiters to find `expect`/`expect.poll`/`expect.soft` arguments, follows same-file identifiers/helpers/destructuring up to eight hops (an implementation cycle guard, not a repository invariant), and matches qualified chain tokens. `e2e/guards/e2e-act-boundaries.ts` exports `ACT_SCAN_PATTERNS` and the in-line marker scanner shared with the assertion scanner.

Three rules make that follow sound, and each one has a fixture that goes red when the rule is reverted:

- **A file-level helper belongs to every test.** A helper declared above or below the test blocks is callable from all of them, so its body is expanded wherever it is called. Stopping at the test boundary hides the read behind a helper declared at the bottom of the file — a false green.
- **A declaration inside another declaration belongs to that inner scope.** A `const` written inside a callback cannot be referenced by an `expect` argument, and substituting it textually overwrites an unrelated parameter of the same name elsewhere in the file.
- **An arrange step is not part of any asserted value.** A statement marked `// e2e-arrange-hook:` is dropped before the value transit is built.

Both guards are pure functions with inline-fixture unit tests. The assertion full scan was enabled in Phase 2 and the ACT full scan in Phase 3, after their respective migrations, so the suite never carried an unattributable red gate.

The business-combination matrix template is:

`ID | requirement/risk | dimensions and values | scenario (arrange → act) | observable expectation | layer | type | environment_if_any | notes | evidence`

`layer` is `unit` / `component` / `integration` / `e2e`; `type` is `behaviour` / `contract guard`.

## Consequences

- The migration inventory is the living table in the planning document; its rows carry the evidence file for each completed transition. This ADR does not duplicate that inventory.
- Retained boundary assertions: preload contract (app and clipboard), native menu state, native dialog answers, real clipboard payloads, handoff ACK, render probes that read rendered DOM, one storage default-state assertion, and perf/residue contracts. Same-file findings are per-finding approvals in `boundary-categories.ts` with an owner and review condition; cross-file helpers remain a documented scanner bypass covered by the review condition, not by a per-finding approval.
- Retained ACT boundaries: native menu clicks, native dialog answers, OS file-open events, real clipboard writes, print transaction, cross-window HTML5 drag, window close and `app.quit()`. Each carries the five fields: concrete reason, narrowest real interface, observable effect still asserted, low-level lock and mutation evidence (or `N/A: reason`).
- Rejected: full black-box conversion, full unit rewrite, file blacklists, in-line comment exemptions for assertions, arrange treated as a boundary exception, environment-wide cartesian matrices, and a permanently red guard used as a migration progress bar.
- Known scanner bypasses, each with an owner and review condition: cross-file helpers (e2e owner, arrange-only, review every phase), dynamic property names and string-composed tokens (guard owner, source scan only, review at phase 6), unbalanced template strings (guard owner, source scan only, review at phase 6) and dynamic test titles (guard owner, `needsReview`, review when adding a spec). The guard is a regression detector, not the only control.
- e2e assertions default to Playwright web-first locator assertions. `expect.poll` is reserved for observable values a locator cannot express; it is not a wait wrapper for DOM locators.
