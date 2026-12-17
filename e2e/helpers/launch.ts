// e2e/helpers/launch.ts
// Shared launch logic for the MarkFlow Electron app under Playwright.
//
// The Vite dev server is started ONCE by the Playwright global setup
// (e2e/global-setup.ts) and shared by every test this avoids the
// "port 5174 already in use" failures we hit when each test spawned its own
// server. launchApp() just launches a fresh Electron instance pointed at that
// shared dev server via VITE_DEV_SERVER_URL.
//
// Each test uses its OWN temporary user-data-dir so the document store is
// isolated (prevents the file_path collision when multiple memory-only
// drafts are created across tests, and keeps tests from polluting real data).
import { existsSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { _electron as electron, ElectronApplication, Page } from 'playwright'
import { mkTempDir, cleanupTempDirs } from './temp'
import { VIEWPORTS } from './viewports'

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const DEV_URL_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', '.dev-url')

// Deterministic content-area viewport pinned for every e2e run. The app launches maximized to the
// host's work area (see electron/main/window.ts), so the CONTENT AREA it renders into varies between
// a developer's large monitor and the CI runner's smaller virtual display — the root cause of
// width-coupled specs passing locally but failing on CI. We pin the content area (the web layout
// viewport that page.setViewportSize sets), NOT the OS window's outer frame: the app's responsive
// layout only measures the content width (its own DOM, via ResizeObserver / --sidebar-width), and the
// OS frame (title bar + borders, platform DPI) differs per machine, so pinning it would not be
// deterministic either. Our chosen width (1024) sits above the window.ts minWidth:800 floor, keeping
// the content area valid.
//
// The size itself lives in helpers/viewports.ts, together with the other named environments and
// the layout arithmetic behind them; individual specs enter one by name (e.g. the 800x600
// fixtures) instead of typing their own numbers.
const DEFAULT_E2E_VIEWPORT = VIEWPORTS.standard

export interface AppHandle {
  electronApp: ElectronApplication
  page: Page
  userDataDir: string
  /**
   * Set `true` when closeApp had to force-kill the Electron tree (graceful close
   * hung or threw). A spec may assert on it as an extra signal; the authoritative
   * signal that a force-kill happened is that closeApp THREW on timeout — that alone
   * fails the test.
   */
  forceKilled?: boolean
}

/**
 * A single native confirm-box invocation as seen at the `electron.dialog.showMessageBox`
 * boundary. This is exactly what the OS would render, so it is the faithful thing to
 * assert on for dialog copy and button labels.
 */
export interface ConfirmCall {
  /** Dialog body copy (e.g. the unsaved-changes message). */
  message: string
  /** Optional secondary copy. */
  detail?: string
  /** The buttons array the OS would render, e.g. ['Keep editing', 'Discard']. */
  buttons?: string[]
  /** Index of the default-focused button. */
  defaultId?: number
  /** Index of the Esc/cancel button. */
  cancelId?: number
  /** Dialog type, e.g. 'question'. */
  type?: string
  /** The canned answer the spy auto-picked (0 = first button, 1 = second, 2 = third/Cancel). */
  response: number
}

/**
 * Spy on the main-process native `electron.dialog.showMessageBox` so e2e tests can BOTH
 * assert the confirm box's copy/buttons AND auto-answer it.
 *
 * Playwright cannot click native OS dialog buttons, so the production `dialog:confirm`
 * handler (electron/main/handlers/dialog.ts) would otherwise block the quit until the
 * 15s closeApp timeout. Instead of stubbing the IPC handler with a fixed boolean, this
 * replaces `dialog.showMessageBox` with a recorder that:
 *   - captures the exact options the production code would pass to the OS box
 *     (message, buttons array, defaultId, cancelId, type);
 *   - returns a canned `response` (default 1 = Discard) so the window closes gracefully.
 *
 * The production `dialog:confirm` handler is left UNTOUCHED and still runs, so the real
 * dirty-close flow (closeWorkspaceSession → app:quit-pending → discard → closeWorkspace +
 * allowQuit after root teardown) is fully exercised; only the native button render is skipped, which
 * Playwright cannot reach anyway.
 */
export async function installConfirmSpy(
  handle: AppHandle,
  opts: {
    defaultResponse?: 0 | 1 | 2 | 3
    responses?: Array<0 | 1 | 2 | 3>
    // Hold the first prompt open so a second close request can arrive while it is undecided.
    deferFirst?: boolean
  } = {},
): Promise<void> {
  const defaultResponse = opts.defaultResponse ?? 1
  const responses = opts.responses
  const deferFirst = opts.deferFirst ?? false
  await handle.electronApp.evaluate(
    (electron, { defaultResponse, responses, deferFirst }) => {
      const dialog = (electron as any).dialog
      const g = globalThis as any
      g.__mf_confirm_calls = g.__mf_confirm_calls ?? []
      // Replace the native box with a recorder + auto-answer. We deliberately do NOT call
      // the real showMessageBox: it would open an OS modal Playwright cannot click, which
      // would block until the 15s closeApp timeout + force-kill. `responses` lets one case
      // answer a chain of dialogs (e.g. four-way choice, then the single unsaved-file guard).
      dialog.showMessageBox = async (o: any) => {
        const index = g.__mf_confirm_calls.length
        const response = responses?.[index] ?? defaultResponse
        const call = {
          message: o?.message,
          detail: o?.detail,
          buttons: o?.buttons,
          defaultId: o?.defaultId,
          cancelId: o?.cancelId,
          type: o?.type,
          response,
        }
        g.__mf_confirm_calls.push(call)
        if (deferFirst && index === 0) {
          return await new Promise((resolve) => {
            g.__mf_confirm_gate = (chosen: 0 | 1 | 2 | 3) => {
              call.response = chosen
              resolve({ response: chosen, checkboxChecked: false })
            }
          })
        }
        return { response, checkboxChecked: false }
      }
    },
    { defaultResponse, responses, deferFirst },
  )
}

/** Release the first prompt held by `deferFirst` with the chosen dialog button index. */
export async function releaseConfirm(
  handle: AppHandle,
  response: 0 | 1 | 2 | 3 = 0,
): Promise<void> {
  await handle.electronApp.evaluate((_electron, chosen) => {
    const g = globalThis as any
    const gate = g.__mf_confirm_gate
    if (!gate) throw new Error('No deferred confirm to release')
    delete g.__mf_confirm_gate
    gate(chosen)
  }, response)
}

/** Read the native confirm invocations recorded by installConfirmSpy. */
export async function getConfirmCalls(handle: AppHandle): Promise<ConfirmCall[]> {
  return handle.electronApp.evaluate(() => (globalThis as any).__mf_confirm_calls ?? [], undefined)
}

/** Launch a fresh Electron instance against the shared Vite dev server. */
export async function launchApp(): Promise<AppHandle> {
  // Prefer the env var (inherited from globalSetup); fall back to the marker file.
  let devUrl = process.env.MARKFLOW_DEV_URL
  if (!devUrl && existsSync(DEV_URL_FILE)) {
    devUrl = readFileSync(DEV_URL_FILE, 'utf-8').trim()
  }
  if (!devUrl) {
    throw new Error('MARKFLOW_DEV_URL is not set — did the Playwright globalSetup run?')
  }

  // Isolated user data dir per test for a clean document store each time.
  // Ownership: this directory is ALLOCATED BY THE TEST HARNESS, so reclaiming it is
  // the harness's own job (mkTempDir tracks it; cleanupTempDirs removes it — see
  // closeApp's finally block). The app only cleans the runtime data it writes inside.
  const userDataDir = mkTempDir('markflow-e2e-')

  const electronApp = await electron.launch({
    // --no-sandbox: required for Electron to launch under the non-root CI runner
    // (GitHub Actions ubuntu-latest). Without it, Electron's chrome-sandbox helper
    // aborts because it expects root:4755 ownership, which `npm ci` never sets and
    // the runner does not grant sudo for. This flag is ONLY used by the e2e path
    // (npm run e2e:full); production builds go through electron-builder and are unaffected.
    args: [
      join(PROJECT_ROOT, 'dist', 'electron', 'index.js'),
      `--user-data-dir=${userDataDir}`,
      '--no-sandbox',
    ],
    env: {
      ...process.env,
      VITE_DEV_SERVER_URL: devUrl,
      // NOTE: deliberately NO test-only environment variable here (ADR 0016) — the main
      // process must not be able to tell that it is "under test". Isolation comes from the
      // real --user-data-dir switch above, which the app honors like any Chromium app.
    },
    timeout: 60_000,
  })

  const page = await electronApp.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  // Pin the deterministic content-area viewport (see DEFAULT_E2E_VIEWPORT) before the spec drives the
  // app, so width-coupled layout is reproducible across machines rather than tracking the host's
  // monitor size. The app measures its own DOM, so pinning the content area — not the OS window frame
  // — is what makes the layout deterministic. Specs that need a different size call
  // page.setViewportSize afterwards, entering a named VIEWPORTS.* environment.
  await page.setViewportSize(DEFAULT_E2E_VIEWPORT)
  return { electronApp, page, userDataDir }
}

/** Wait for the React app root to mount and render something meaningful. */
export async function waitForAppReady(page: Page): Promise<void> {
  await page.waitForSelector('#root', { timeout: 30_000 })
  await page.waitForFunction(
    () => {
      const root = document.querySelector('#root')
      return !!root && root.childElementCount > 0
    },
    { timeout: 30_000 },
  )
  // Pin the UI language to English so assertions are stable regardless of
  // the host system's locale (the app follows navigator.language by default
  // and would render Chinese on a Chinese host, breaking text-based matches).
  await forceEnglish(page)
}

/**
 * Switch the running app to the English locale via the same store action the
 * language menu uses, so i18next + React re-render with the English strings.
 */
export async function forceEnglish(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as any
    if (w.__uiStore && w.__uiStore.getState().language !== 'en') {
      w.__uiStore.getState().setLanguage('en')
    }
  })
}

/**
 * Tear down the Electron app (Vite is torn down by the global teardown).
 *
 * Tries a graceful close first; if it does not resolve within CLOSE_TIMEOUT_MS
 * (the renderer may be dead/unresponsive, the quit-guard's 5s safety net may
 * not have fired yet, etc.), force-kills the Electron process so no zombie
 * window ever remains after a run.
 *
 * A TIMEOUT is a test FAILURE (closeApp throws): a hung app is a leaked,
 * un-reclaimed process, and letting the run go green would hide it. Any other
 * close failure (e.g. the app already exited) force-kills best-effort but does
 * NOT fail the test. The force-kill is narrowed to a live PID only, so a recycled
 * PID is never harmed. The residue gate (e2e/residue-gate) then independently
 * asserts that no temp directory this run allocated survived.
 *
 * Before closing, the unsaved-changes confirm (a native electron.dialog.showMessageBox
 * handled in the MAIN process via the `dialog:confirm` IPC) is auto-answered as
 * Discard in the main process see the inline note below. Playwright cannot click
 * native OS dialog buttons, so a dirty workspace would otherwise block the graceful
 * quit until CLOSE_TIMEOUT_MS and force-kill the tree (noisy + ~15s slower per dirty
 * test, and it skips the real graceful exit + folder-watcher teardown). Auto-answering
 * still drives the REAL window-close flow and only bypasses the native button render.
 */
export async function closeApp(handle: AppHandle): Promise<void> {
  // The harness reclaims every temp dir it allocated. Doing this in `finally`
  // means a failed close, a force-kill, or an early return can never leak them.
  try {
    await closeAppInternal(handle)
  } finally {
    cleanupTempDirs()
  }
}

/**
 * What to do when `electronApp.close()` rejected. A pure decision so the whole
 * matrix (timedOut × alreadyClosed × pidAlive) can be locked by a unit test
 * instead of depending on a hung Electron process (docs/agents/testing.md,
 * "Assert the logic you wrote").
 *
 * - `no-op`: the app already exited, or a non-timeout close error with a dead PID.
 * - `force-kill`: a non-timeout close error with a live PID — clean up, do not fail.
 * - `fail-timeout-gone`: timed out but process already gone — fail, nothing to kill.
 * - `force-kill-and-fail`: timed out with a live PID — kill the tree AND fail.
 *
 * A timeout is ALWAYS a failure: a hung app is a leaked process, and letting the
 * run go green hid it. Only a live PID may be killed, so a recycled PID is never
 * sent `taskkill`.
 */
export type CloseFailureOutcome =
  'no-op' | 'force-kill' | 'fail-timeout-gone' | 'force-kill-and-fail'

export function classifyCloseFailure(input: {
  timedOut: boolean
  alreadyClosed: boolean
  pidAlive: boolean
}): CloseFailureOutcome {
  if (input.alreadyClosed) return 'no-op'
  if (input.timedOut) return input.pidAlive ? 'force-kill-and-fail' : 'fail-timeout-gone'
  return input.pidAlive ? 'force-kill' : 'no-op'
}

/** Build the timeout failure, preserving the original error as `cause`. */
export function closeFailureError(
  outcome: 'fail-timeout-gone' | 'force-kill-and-fail',
  timeoutMs: number,
  underlyingMessage: string,
  cause: unknown,
): Error {
  const detail =
    outcome === 'force-kill-and-fail'
      ? 'force-killed the Electron process tree. A hung app is a leaked, un-reclaimed process'
      : 'but the process was already gone. Treat the hang as a test FAILURE'
  // `Object.assign(new Error(...), { cause })` is the repo's documented idiom for
  // preserving the original error (CONTRIBUTING.md "Coding Conventions"): the
  // `new Error(msg, { cause })` constructor overload is not typed under the
  // project's TS7 lib target, so ESLint's preserve-caught-error rule is satisfied
  // this way instead. See electron/main/ipc/export.ts for the same pattern.
  return Object.assign(
    new Error(
      `[e2e] closeApp: graceful close timed out after ${timeoutMs}ms; ` +
        `${detail} — this is a test FAILURE, not a warning. ` +
        `Underlying error: ${underlyingMessage}`,
    ),
    { cause },
  )
}

async function closeAppInternal(handle: AppHandle): Promise<void> {
  const CLOSE_TIMEOUT_MS = 15_000
  let timedOut = false
  // process() can throw (TypeError: reading '_object') if the ElectronApplication
  // has already been torn down e.g. when a test drove the app to exit on its own
  // (clean quit path) and then afterEach calls closeApp. Resolve the pid defensively
  // so closeApp is a no-op for an already-exited app instead of crashing the test.
  let pid: number | undefined
  try {
    pid = handle.electronApp.process()?.pid
  } catch {
    /* app already exited nothing to clean up */
    return
  }
  // Auto-answer the app's unsaved-changes confirm as Discard BEFORE the graceful
  // close, so a dirty workspace quits cleanly instead of hanging on the native
  // dialog until the 15s timeout. The confirm is a native electron.dialog.showMessageBox
  // (electron/main/handlers/dialog.ts) invoked from the renderer over the `dialog:confirm`
  // IPC; Playwright cannot click native OS dialog buttons, so we spy `showMessageBox`
  // (installConfirmSpy) to record + auto-answer. This is the same mechanism
  // e2e/app/quit-unsaved-regression.e2e.spec.ts uses (there answering `false` to keep
  // editing); here we answer `1` (Discard).
  //
  // Crucially this does NOT bypass the dirty scenario: closeWorkspaceSession() still takes
  // its dirty branch, sends app:quit-pending (disarming the 5s safety net), and after the
  // (auto-answered) discard calls closeWorkspace() + allowQuit() once the root teardown settles,
  // so the app exits gracefully and `will-quit` tears down the folder watcher. Only the native button render is skipped,
  // which Playwright cannot reach anyway. The 15s timeout + force-kill below remain the
  // ultimate fallback for a genuinely unresponsive app.
  try {
    await installConfirmSpy(handle, { defaultResponse: 1 })
  } catch {
    /* app already gone; the close path below tolerates it */
  }
  // Similarly, electronApp.close() may throw synchronously on an already-closed
  // app; treat that as success (graceful close is already done).
  let alreadyClosed = false
  try {
    await Promise.race([
      handle.electronApp.close(),
      new Promise<void>((_, reject) =>
        setTimeout(() => {
          timedOut = true
          reject(new Error('electronApp.close() timed out'))
        }, CLOSE_TIMEOUT_MS),
      ),
    ])
  } catch (err) {
    // If the app already exited (process gone), close() threw but there's nothing
    // to clean up don't report this as a timeout
    const msg = (err as Error)?.message ?? String(err)
    if (/Cannot read properties of undefined|_object|Target page.*closed/i.test(msg)) {
      alreadyClosed = true
    }
    const outcome = classifyCloseFailure({
      timedOut,
      alreadyClosed,
      pidAlive: Boolean(pid) && isProcessAlive(pid as number),
    })
    if (outcome === 'force-kill' || outcome === 'force-kill-and-fail') {
      // Force-kill the process TREE so no zombie Electron child (GPU/renderer/
      // utility) lingers: killing only the main PID orphan-reparents the children
      // to explorer/init on Windows and they keep running, which previously left
      // 4+ residual electron.exe processes after a run and stalled the Playwright
      // worker teardown. The liveness check above narrows the collateral kill: a
      // close() that threw because the app already exited must never send taskkill
      // to a PID the OS may have recycled onto an unrelated process.
      killProcessTree(pid as number)
      handle.forceKilled = true
    }
    if (outcome === 'fail-timeout-gone' || outcome === 'force-kill-and-fail') {
      // A hung app is a leaked, un-reclaimed process. Turning this into a thrown
      // error is what makes it a real test FAILURE — previously it was only a
      // console.warn, so a hung app let the run go green. The residue gate then
      // independently asserts that no temp directory it owned was left behind.
      throw closeFailureError(outcome, CLOSE_TIMEOUT_MS, msg, err)
    }
  }
}

/**
 * Kill a process AND all its descendants. On Windows, SIGKILL from Node only
 * terminates the target PID, leaving child processes (Electron's GPU/renderer/
 * utility children) orphaned. `taskkill /T /F` walks the tree and kills them all.
 * On POSIX the SAME orphaning happens (children reparent to init), so we kill the
 * direct children first via `pkill -P` (exists on macOS and Linux) and then SIGKILL
 * the main PID. Order matters: kill children BEFORE the main, else they reparent and
 * `-P` no longer matches them. `pkill` missing is a no-op; we still SIGKILL the main.
 */
/**
 * Cross-platform liveness probe used to narrow the force-kill (see closeAppInternal):
 * we never send taskkill to a PID that is already gone, because the OS may have
 * recycled it onto an unrelated process. `process.kill(pid, 0)` is Node's existence
 * check — it throws `ESRCH` when the PID is missing and does nothing otherwise.
 */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function killProcessTree(pid?: number): void {
  if (!pid) return
  try {
    if (process.platform === 'win32') {
      // /T = kill child processes of the given PID; /F = force.
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        shell: false,
        windowsHide: true,
      })
    } else {
      // Kill direct children (zygote/gpu/utility) FIRST, then the main PID, so the
      // children don't get reparented to init before we can target them by parent.
      // When the zygote dies, its renderer children exit too this one-level walk plus
      // the cascade mirrors Windows `taskkill /T` (transitive tree kill).
      try {
        spawnSync('pkill', ['-9', '-P', String(pid)], { stdio: 'ignore' })
      } catch {
        /* pkill unavailable (unexpected on macOS/Linux) */
      }
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        /* already dead */
      }
    }
  } catch {
    // ignore nothing more we can do
  }
}
