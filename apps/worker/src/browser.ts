import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserContext, CDPSession, Locator, Page } from "playwright";
import {
  capturePdfDownload,
  MAX_DOWNLOAD_BYTES,
  type PdfDownload,
  readDownloadFailures,
} from "./downloads.ts";
import { WorkerError } from "./errors.ts";
import { validatePublicUrl } from "./network.ts";
import { startEgressProxy } from "./proxy.ts";
import { centroBoundingBox } from "./ref-geometry.ts";
import { buildSnapshotWithTargets, type SnapshotAxNode, type SnapshotTarget } from "./snapshot.ts";
import {
  ATRIBUTO_REF_DOM,
  resolverObjetivoRef,
  type SnapshotRefState,
} from "./snapshot-refs.ts";

export interface Session {
  id: string;
  title: string;
  url: string;
  status: "active" | "closed" | "error";
  updatedAt: string;
}
type Running = {
  context: BrowserContext;
  page: Page;
  touched: number;
  pending: Set<Promise<void>>;
  downloadError?: boolean;
};
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TECLAS_PERMITIDAS =
  /^(Enter|Tab|Escape|Backspace|Delete|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown|Control\+a|Meta\+a|Shift\+Tab)$/;

export function validateSessionId(id: unknown): string {
  if (typeof id !== "string" || !SESSION_ID.test(id))
    throw new WorkerError("INVALID_SESSION", "A valid UUID session ID is required.");
  return id.toLowerCase();
}

export async function createBrowserManager(
  options: {
    dataDir: string;
    maxSessions?: number;
    idleTimeoutMs?: number;
  },
  createProxy = startEgressProxy,
) {
  const { dataDir, maxSessions = 3, idleTimeoutMs = 30 * 60_000 } = options;
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const sessions = new Map<string, Session>();
  const running = new Map<string, Running>();
  const queues = new Map<string, Promise<unknown>>();
  const snapshots = new Map<string, SnapshotRefState>();
  const proxy = await createProxy();
  let snapshotSeq = 0;
  for (const id of await readdir(dataDir)) {
    if (!SESSION_ID.test(id)) continue;
    try {
      const stored = JSON.parse(
        await readFile(join(dataDir, id, "session.json"), "utf8"),
      ) as Session;
      sessions.set(id, { ...stored, id, status: "closed" });
    } catch {
      /* An incomplete first launch has no session metadata to restore. */
    }
    if (sessions.has(id)) await readDownloadFailures(join(dataDir, id), true);
  }
  const directory = (id: string) => join(dataDir, validateSessionId(id));
  async function persist(session: Session) {
    const path = join(directory(session.id), "session.json");
    await writeFile(`${path}.tmp`, JSON.stringify(session), { mode: 0o600 });
    await rename(`${path}.tmp`, path);
  }
  async function serial<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const previous = queues.get(id) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(fn);
    queues.set(id, next);
    try {
      return await next;
    } finally {
      if (queues.get(id) === next) queues.delete(id);
    }
  }
  function active(id: string) {
    const value = running.get(id);
    if (!value || value.page.isClosed())
      throw new WorkerError(
        "SESSION_CLOSED",
        "Open this browser session before using its console.",
        409,
      );
    value.touched = Date.now();
    return value;
  }

  /**
   * Marks the DOM elements that own each snapshot ref. Only elements that can
   * be marked are returned: a ref that cannot be resolved back must never be
   * exposed to the caller.
   */
  async function marcarRefsSnapshot(
    page: Page,
    cdp: CDPSession,
    targets: readonly SnapshotTarget[],
  ): Promise<Set<string>> {
    const marcados = new Set<string>();
    // Fixed worker script; it never accepts caller HTML or selectors.
    await page.evaluate((attr) => {
      document.querySelectorAll(`[${attr}]`).forEach((node) => {
        node.removeAttribute(attr);
      });
    }, ATRIBUTO_REF_DOM);
    await cdp.send("DOM.enable").catch(() => {});
    for (const target of targets) {
      try {
        const resolved = (await cdp.send("DOM.resolveNode", {
          backendNodeId: target.backendDOMNodeId,
        })) as { object?: { objectId?: string } };
        const objectId = resolved.object?.objectId;
        if (!objectId) continue;
        await cdp.send("Runtime.callFunctionOn", {
          objectId,
          functionDeclaration: "function (attr, ref) { this.setAttribute(attr, ref); }",
          arguments: [{ value: ATRIBUTO_REF_DOM }, { value: target.ref }],
        });
        // Only expose refs the top-level page can resolve to exactly one
        // element (elements inside frames are not addressable this way).
        const count = await page.locator(`[${ATRIBUTO_REF_DOM}="${target.ref}"]`).count();
        if (count === 1) marcados.add(target.ref);
      } catch {
        // Omit the node: an unmarkable ref is not usable.
      }
    }
    return marcados;
  }

  /**
   * Resolves a snapshot ref to a real click point: scrolls the marked element
   * into view, measures its bounding box and verifies that the center of that
   * box belongs to the same element (no overlay, no off-screen target).
   *
   * The returned `position` is relative to the element's padding box, which is
   * what Playwright's `locator.click({ position })` expects. Using locator
   * click (instead of raw mouse events) keeps Playwright's auto-wait for a
   * navigation triggered by the click, so the next request never reads a
   * document that is still being replaced.
   */
  async function resolverCentroRef(
    page: Page,
    locator: Locator,
    ref: string,
  ): Promise<{
    x: number;
    y: number;
    width: number;
    height: number;
    position: { x: number; y: number };
  }> {
    try {
      await locator.scrollIntoViewIfNeeded({ timeout: 10_000 });
    } catch {
      throw new WorkerError(
        "REF_NOT_ACTIONABLE",
        "The element could not be scrolled into view; request a new snapshot.",
        409,
      );
    }
    const box = await locator.boundingBox({ timeout: 10_000 }).catch(() => null);
    const viewport = page.viewportSize() ?? { width: 1280, height: 800 };
    const center = centroBoundingBox(box, viewport);
    if (!box || !center)
      throw new WorkerError(
        "REF_NOT_ACTIONABLE",
        "The element has no visible area inside the viewport; request a new snapshot.",
        409,
      );
    // Playwright's click position is relative to the padding box, so discount
    // the top/left border from the border-box center measured above.
    const borders = await locator
      .evaluate((element) => {
        const style = getComputedStyle(element);
        return {
          left: Number.parseFloat(style.borderLeftWidth) || 0,
          top: Number.parseFloat(style.borderTopWidth) || 0,
        };
      })
      .catch(() => ({ left: 0, top: 0 }));
    // Fixed worker script: it only checks whether the center of the bounding
    // box reaches the element marked with this opaque ref. It never evaluates
    // caller code or a caller selector.
    const alcanzable = await page
      .evaluate(
        ({ attr, targetRef, x, y }) => {
          const hit = document.elementFromPoint(x, y);
          return hit instanceof Element && hit.closest(`[${attr}="${targetRef}"]`) !== null;
        },
        { attr: ATRIBUTO_REF_DOM, targetRef: ref, x: center.x, y: center.y },
      )
      .catch(() => false);
    if (!alcanzable)
      throw new WorkerError(
        "REF_NOT_ACTIONABLE",
        "The center of the element is covered or unreachable; request a new snapshot.",
        409,
      );
    return {
      x: center.x,
      y: center.y,
      width: box.width,
      height: box.height,
      position: {
        x: center.x - box.x - borders.left,
        y: center.y - box.y - borders.top,
      },
    };
  }

  /** Runs a click/type/key action against a ref already resolved to a selector. */
  async function accionarPorRef(
    page: Page,
    input: Record<string, unknown>,
    selector: string,
    ref: string,
  ): Promise<void> {
    const { type } = input;
    // `tecla` is the harness wire name for the same field.
    const key = input.key ?? input.tecla;
    if (type === "scroll")
      throw new WorkerError("INVALID_INPUT", "scroll does not accept a snapshot ref.");
    const locator = page.locator(selector);
    const count = await locator.count();
    if (count === 0)
      throw new WorkerError(
        "REF_NOT_FOUND",
        "The ref is not present in the current page; request a new snapshot.",
        409,
      );
    if (count > 1)
      throw new WorkerError(
        "REF_AMBIGUOUS",
        "The ref resolves to more than one element; request a new snapshot.",
        409,
      );
    try {
      if (type === "click") {
        if (input.x !== undefined || input.y !== undefined)
          throw new WorkerError(
            "INVALID_INPUT",
            "Click by ref does not accept x/y coordinates.",
          );
        // Real pointer click at the center of the element's bounding box.
        const point = await resolverCentroRef(page, locator, ref);
        await locator.click({
          position: point.position,
          timeout: 10_000,
        });
        return;
      }
      if (type === "text") {
        const text = input.text ?? input.texto;
        if (typeof text !== "string" || text.length > 10_000)
          throw new WorkerError("INVALID_INPUT", "Text input is limited to 10,000 characters.");
        const aceptaTexto = await locator.evaluate((element) => {
          if (element instanceof HTMLTextAreaElement)
            return !element.matches(":disabled") && !element.readOnly;
          if (element instanceof HTMLElement && element.isContentEditable) return true;
          if (!(element instanceof HTMLInputElement)) return false;
          if (element.matches(":disabled") || element.readOnly) return false;
          return ["email", "number", "password", "search", "tel", "text", "url"].includes(
            element.type.toLowerCase(),
          );
        });
        if (!aceptaTexto)
          throw new WorkerError(
            "REF_NOT_ACTIONABLE",
            "The element does not accept text input; request a new snapshot.",
            409,
          );
        // Real pointer focus at the center, then real keyboard input. The
        // select-all keeps the legacy replace semantics of `text` by ref.
        const point = await resolverCentroRef(page, locator, ref);
        await locator.click({
          position: point.position,
          timeout: 10_000,
        });
        await page.keyboard.press("ControlOrMeta+A");
        await page.keyboard.insertText(text);
        if (input.enviar === true || input.enter === true) await page.keyboard.press("Enter");
        return;
      }
      if (type === "key") {
        if (typeof key !== "string" || !TECLAS_PERMITIDAS.test(key))
          throw new WorkerError("INVALID_INPUT", "Unsupported key.");
        await locator.focus();
        await page.keyboard.press(key);
        return;
      }
      throw new WorkerError("INVALID_INPUT", "Unsupported input type for a snapshot ref.");
    } catch (error) {
      if (error instanceof WorkerError) throw error;
      throw new WorkerError(
        "REF_NOT_ACTIONABLE",
        "The element could not be acted on; request a new snapshot.",
        409,
      );
    }
  }

  async function refresh(id: string) {
    const instance = active(id);
    if (instance.page.url() !== "about:blank") await validatePublicUrl(instance.page.url());
    const session: Session = {
      id,
      title: (await instance.page.title()).slice(0, 300),
      url: instance.page.url(),
      status: "active",
      updatedAt: new Date().toISOString(),
    };
    sessions.set(id, session);
    await persist(session);
    return session;
  }
  async function downloads(id: string): Promise<PdfDownload[]> {
    if (!sessions.has(id))
      throw new WorkerError("SESSION_NOT_FOUND", "Browser session not found.", 404);
    const folder = join(directory(id), "downloads");
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const list: PdfDownload[] = [];
    for (const name of await readdir(folder)) {
      if (!name.endsWith(".json")) continue;
      const item = JSON.parse(await readFile(join(folder, name), "utf8")) as PdfDownload;
      list.push(item);
    }
    return list;
  }
  async function navigate(id: string, url: string) {
    const target = await validatePublicUrl(url);
    // Any navigation invalidates the refs produced by the previous page.
    snapshots.delete(id);
    const { page } = active(id);
    try {
      await page.goto(target.url.href, { waitUntil: "domcontentloaded", timeout: 20_000 });
      // Chromium can follow redirects outside Playwright's initial route hook.
      // The proxy blocks those sockets, but its 403 is still an HTTP response:
      // validate the final location so the API does not report it as success.
      await validatePublicUrl(page.url());
    } catch (error) {
      if (error instanceof WorkerError && error.code === "BLOCKED_URL") {
        await page.goto("about:blank", { timeout: 5000 });
      }
      // A successful attachment intentionally aborts page navigation.
      if (!(error instanceof Error && /Download is starting/.test(error.message))) {
        throw new WorkerError(
          "NAVIGATION_FAILED",
          "The page could not be loaded. It may be unreachable or contain a blocked destination.",
          502,
        );
      }
    }
    return refresh(id);
  }
  async function closeSession(id: string) {
    const instance = running.get(id);
    const stored = sessions.get(id);
    if (!stored) throw new WorkerError("SESSION_NOT_FOUND", "Browser session not found.", 404);
    snapshots.delete(id);
    if (instance) {
      try {
        await instance.context.storageState({ path: join(directory(id), "storage.json") });
      } catch {
        // Cookie persistence is best-effort during teardown. A crashed or
        // unreachable browser must still release its context and session slot.
      }
      await instance.context.close().catch(() => {});
      await Promise.allSettled(instance.pending);
      running.delete(id);
    }
    const result: Session = { ...stored, status: "closed", updatedAt: new Date().toISOString() };
    sessions.set(id, result);
    await persist(result);
    return result;
  }
  async function createSession(id: string, url: string) {
    await validatePublicUrl(url);
    snapshots.delete(id);
    if (running.has(id)) return navigate(id, url);
    if (running.size >= maxSessions)
      throw new WorkerError(
        "SESSION_LIMIT",
        `Close an active session before opening another (limit ${maxSessions}).`,
        409,
      );
    if (!sessions.has(id) && sessions.size >= 20)
      throw new WorkerError(
        "PROFILE_LIMIT",
        "The worker has reached its 20 saved-profile limit.",
        409,
      );
    const previous = sessions.get(id);
    const profileDir = join(directory(id), "profile");
    const tempDirectory = join("/tmp", `openmuse-downloads-${id}`);
    await mkdir(profileDir, { recursive: true, mode: 0o700 });
    await mkdir(tempDirectory, { recursive: true, mode: 0o700 });
    let context: BrowserContext;
    try {
      const { chromium } = await import("playwright");
      context = await chromium.launchPersistentContext(profileDir, {
        // Chromium does not need the worker API credential in its environment.
        env: {
          HOME: process.env.HOME ?? "/tmp",
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          LANG: "C.UTF-8",
        },
        headless: true,
        viewport: { width: 1280, height: 800 },
        proxy: { server: proxy.url, bypass: "<-loopback>" },
        serviceWorkers: "block",
        acceptDownloads: true,
        downloadsPath: tempDirectory,
        timeout: 25_000,
        args: [
          "--disable-quic",
          "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
          "--disable-extensions",
          "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
        ],
      });
    } catch {
      if (!previous) await rm(directory(id), { recursive: true, force: true });
      await rm(tempDirectory, { recursive: true, force: true });
      throw new WorkerError(
        "BROWSER_UNAVAILABLE",
        "Chromium could not start. Rebuild the browser-worker image and check its resource limits.",
        503,
      );
    }
    try {
      const statePath = join(directory(id), "storage.json");
      try {
        const state = JSON.parse(await readFile(statePath, "utf8")) as Awaited<
          ReturnType<BrowserContext["storageState"]>
        >;
        await context.addCookies(state.cookies);
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      }
      await context.route("**/*", async (route) => {
        try {
          await validatePublicUrl(route.request().url());
          await route.continue();
        } catch {
          await route.abort("blockedbyclient").catch(() => {});
        }
      });
      await context.routeWebSocket("**/*", (socket) => socket.close());
      for (const old of context.pages()) await old.close();
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      // Any main-frame navigation invalidates the refs produced by the old
      // page, including navigations that start after an action returned.
      page.on("framenavigated", (frame) => {
        if (frame === page.mainFrame()) snapshots.delete(id);
      });
      const instance: Running = { context, page, touched: Date.now(), pending: new Set() };
      running.set(id, instance);
      context.on("page", (popup) => {
        void popup.close();
      });
      page.on("dialog", (dialog) => {
        void dialog.dismiss();
      });
      page.on("download", (download) => {
        const pending = downloads(id).then((saved) =>
          capturePdfDownload({
            directory: directory(id),
            tempDirectory,
            download,
            limitReached: saved.length + instance.pending.size > 20,
          }),
        );
        instance.pending.add(pending);
        void pending.then(
          () => instance.pending.delete(pending),
          () => {
            instance.downloadError = true;
            instance.pending.delete(pending);
          },
        );
      });
      const initial: Session = {
        id,
        title: previous?.title ?? "New session",
        url,
        status: "active",
        updatedAt: new Date().toISOString(),
      };
      sessions.set(id, initial);
      await persist(initial);
      return await navigate(id, url);
    } catch (error) {
      await context.close().catch(() => {});
      await Promise.allSettled(running.get(id)?.pending ?? []);
      running.delete(id);
      if (previous) {
        const failed: Session = {
          ...previous,
          url,
          status: "error",
          updatedAt: new Date().toISOString(),
        };
        sessions.set(id, failed);
        await persist(failed);
      } else {
        sessions.delete(id);
        await rm(directory(id), { recursive: true, force: true });
      }
      await rm(tempDirectory, { recursive: true, force: true });
      throw error;
    }
  }
  const sweeper = setInterval(() => {
    for (const [id, instance] of running)
      if (Date.now() - instance.touched > idleTimeoutMs) {
        void serial(id, () => closeSession(id)).catch(() => {});
      }
  }, 60_000);
  sweeper.unref();
  return {
    list: () => [...sessions.values()],
    create: (id: string, url: string) =>
      serial("create", () => serial(id, () => createSession(id, url))),
    navigate: (id: string, url: string) => serial(id, () => navigate(id, url)),
    closeSession: (id: string) => serial(id, () => closeSession(id)),
    screenshot: (id: string) =>
      serial(id, () => active(id).page.screenshot({ type: "png", timeout: 10_000 })),
    snapshot: (id: string) =>
      serial(id, async () => {
        const { page } = active(id);
        await validatePublicUrl(page.url());
        const cdp = await page.context().newCDPSession(page);
        try {
          let nodes: SnapshotAxNode[] = [];
          try {
            await cdp.send("Accessibility.enable");
            const tree = (await cdp.send("Accessibility.getFullAXTree")) as {
              nodes?: SnapshotAxNode[];
            };
            nodes = Array.isArray(tree.nodes) ? tree.nodes : [];
          } catch {
            throw new WorkerError(
              "SNAPSHOT_FAILED",
              "The accessibility tree of the page could not be read.",
              502,
            );
          }
          const session = await refresh(id);
          const snapshotId = ++snapshotSeq;
          const built = buildSnapshotWithTargets(nodes, {
            url: session.url,
            title: session.title,
          });
          const marcados = await marcarRefsSnapshot(page, cdp, built.targets);
          const elements = built.snapshot.elements.filter((element) =>
            marcados.has(element.ref),
          );
          // An element that could not be marked is not usable by ref; report
          // the snapshot as truncated instead of exposing a dead ref.
          const truncated =
            built.snapshot.truncated || elements.length !== built.snapshot.elements.length;
          snapshots.set(id, {
            snapshotId,
            refs: new Set(elements.map((element) => element.ref)),
          });
          return {
            snapshotId,
            ...built.snapshot,
            truncated,
            elements,
          };
        } finally {
          await cdp.detach().catch(() => {});
        }
      }),
    read: (id: string) =>
      serial(id, async () => {
        const { page } = active(id);
        await validatePublicUrl(page.url());
        // Evaluation is fixed by the worker; callers cannot inject JavaScript.
        const result = await page.evaluate(() => {
          const text = document.body?.innerText ?? "";
          return {
            url: location.href,
            title: document.title.slice(0, 300),
            text: text.slice(0, 100_000),
            truncated: text.length > 100_000,
          };
        });
        await validatePublicUrl(result.url);
        const session: Session = {
          id,
          url: result.url,
          title: result.title,
          status: "active",
          updatedAt: new Date().toISOString(),
        };
        sessions.set(id, session);
        await persist(session);
        return result;
      }),
    input: (id: string, input: Record<string, unknown>) =>
      serial(id, async () => {
        const { page } = active(id);
        const { type, x, y, key, text, deltaY } = input;
        const objetivo = resolverObjetivoRef(input, snapshots.get(id));
        const before = page.url();
        if (objetivo) {
          await accionarPorRef(page, input, objetivo.selector, objetivo.ref);
        } else if (
          type === "click" &&
          typeof x === "number" &&
          typeof y === "number" &&
          Number.isFinite(x) &&
          Number.isFinite(y) &&
          x >= 0 &&
          x < 1280 &&
          y >= 0 &&
          y < 800
        )
          await page.mouse.click(x, y);
        else if (type === "text" && typeof text === "string" && text.length <= 10_000)
          await page.keyboard.insertText(text);
        else if (type === "key" && typeof key === "string" && TECLAS_PERMITIDAS.test(key))
          await page.keyboard.press(key);
        else if (
          type === "scroll" &&
          typeof deltaY === "number" &&
          Number.isFinite(deltaY) &&
          Math.abs(deltaY) <= 5000
        )
          await page.mouse.wheel(0, deltaY);
        else throw new WorkerError("INVALID_INPUT", "Unsupported browser input or coordinates.");
        const session = await refresh(id);
        // A click or Enter may navigate; refs from the old page are stale.
        if (session.url !== before) snapshots.delete(id);
        return session;
      }),
    downloads: async (id: string) => {
      const saved = await downloads(id);
      if (running.get(id)?.downloadError)
        throw new WorkerError(
          "DOWNLOAD_STORE_FAILED",
          "A download outcome could not be saved. Check worker storage and try again.",
          500,
        );
      return { downloads: saved, failures: await readDownloadFailures(directory(id)) };
    },
    download: async (id: string, downloadId: string) => {
      validateSessionId(downloadId);
      const metadata = (await downloads(id)).find((item) => item.id === downloadId);
      if (!metadata) throw new WorkerError("DOWNLOAD_NOT_FOUND", "PDF download not found.", 404);
      const path = join(directory(id), "downloads", `${downloadId}.pdf`);
      const info = await stat(path);
      if (info.size > MAX_DOWNLOAD_BYTES)
        throw new WorkerError("DOWNLOAD_TOO_LARGE", "The PDF exceeds 10 MiB.", 413);
      return { metadata, bytes: await readFile(path) };
    },
    close: async () => {
      clearInterval(sweeper);
      await Promise.allSettled([...queues.values()]);
      await Promise.allSettled([...running.keys()].map(closeSession));
      await proxy.close();
    },
  };
}
