import assert from "node:assert/strict";
import { type ChildProcess, fork } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createBrowserManager } from "../src/browser.ts";
import { createBrowserFixture, fixtureOrigin, fixtureText, fixtureTitle } from "./fixtures.ts";
import { checkBrowserWorker, type WorkerAddress } from "./worker-checks.ts";

test("real Chromium cleans failed profiles and restores a saved UUID after worker restart", {
  timeout: 90_000,
}, async (t) => {
  const fixture = await createBrowserFixture();
  t.after(async () => {
    try {
      await fixture.close();
    } finally {
      assert.deepEqual(fixture.unexpected, []);
    }
  });
  const dataDir = await mkdtemp(join(tmpdir(), "openmuse-browser-lifecycle-"));
  const id = randomUUID();
  const failedId = randomUUID();
  let browser: Awaited<ReturnType<typeof createBrowserManager>> | undefined;
  try {
    const createProxy = fixture.createProxy;
    browser = await createBrowserManager({ dataDir }, createProxy);

    // A private destination must be rejected before the injected sender runs.
    const proxyAddress = new URL(fixture.proxyUrl);
    const blocked = await new Promise<number>((resolve, reject) => {
      const outgoing = request(
        {
          hostname: proxyAddress.hostname,
          port: proxyAddress.port,
          path: "http://127.0.0.1/blocked",
        },
        (response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
        },
      );
      outgoing.on("error", reject);
      outgoing.end();
    });
    assert.equal(blocked, 403);
    assert.deepEqual(fixture.paths, [], "private requests never reach the fixture server");
    await assert.rejects(browser.create(failedId, "http://127.0.0.1/blocked"), {
      code: "BLOCKED_URL",
    });
    await assert.rejects(browser.create(failedId, `${fixtureOrigin}/redirect-private`), {
      code: "NAVIGATION_FAILED",
    });
    assert.equal(fixture.paths.filter((path) => path === "/redirect-private").length, 1);
    assert.equal(browser.list().length, 0, "failed creation must release its saved-profile slot");
    assert.equal(
      (await readdir(dataDir)).includes(failedId),
      false,
      "unclaimed profile is removed",
    );

    await browser.create(id, `${fixtureOrigin}/page`);
    assert.deepEqual(await browser.read(id), {
      url: `${fixtureOrigin}/page`,
      title: fixtureTitle,
      text: fixtureText,
      truncated: false,
    });
    await browser.navigate(id, `${fixtureOrigin}/seed`);
    await browser.closeSession(id);
    await browser.close();
    browser = await createBrowserManager({ dataDir }, createProxy);
    assert.equal(browser.list()[0]?.status, "closed");
    const reopened = await browser.create(id, `${fixtureOrigin}/page`);
    assert.equal(reopened.id, id);
    assert.equal(reopened.title, fixtureTitle);
    assert.deepEqual(await browser.read(id), {
      url: `${fixtureOrigin}/page`,
      title: fixtureTitle,
      text: fixtureText,
      truncated: false,
    });
    await browser.navigate(id, `${fixtureOrigin}/state`);
    assert.equal((await browser.read(id)).text, "retained");
    assert.equal(fixture.paths.filter((path) => path === "/seed").length, 1);

    for (const size of [100_000, 100_001]) {
      const url = `${fixtureOrigin}/large?size=${size}`;
      await browser.navigate(id, url);
      assert.deepEqual(await browser.read(id), {
        url,
        title: fixtureTitle,
        text: "x".repeat(100_000),
        truncated: size > 100_000,
      });
    }
    await browser.closeSession(id);
    const state = JSON.parse(await readFile(join(dataDir, id, "storage.json"), "utf8"));
    assert(
      state.origins
        .find((item: { origin: string }) => item.origin === fixtureOrigin)
        ?.localStorage.some(
          (item: { name: string; value: string }) =>
            item.name === "openmuse-profile-test" && item.value === "retained",
        ),
    );
  } finally {
    try {
      await browser?.close();
    } finally {
      await rm(dataDir, { recursive: true, force: true });
      for (const sessionId of [id, failedId])
        await rm(join("/tmp", `openmuse-downloads-${sessionId}`), { recursive: true, force: true });
    }
  }
});

test("real worker API preserves fixture downloads and browser storage across process restart", {
  timeout: 90_000,
}, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "openmuse-worker-fixtures-"));
  const token = randomBytes(32).toString("hex");
  let child: ChildProcess | undefined;
  let output = "";
  async function start(): Promise<WorkerAddress> {
    child = fork(fileURLToPath(new URL("./fixture-worker.ts", import.meta.url)), [], {
      execArgv: ["--experimental-strip-types"],
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      env: {
        ...process.env,
        WORKER_TOKEN: token,
        WORKER_DATA_DIR: dataDir,
        WORKER_HOST: "127.0.0.1",
        WORKER_TEST_PORT: "0",
        WORKER_FIXTURE_PORT: "0",
      },
    });
    output = "";
    for (const stream of [child.stdout, child.stderr])
      stream?.on("data", (chunk) => {
        output = `${output}${chunk}`.slice(-6000);
      });
    const [address] = await Promise.race([
      once(child, "message", { signal: AbortSignal.timeout(15_000) }),
      once(child, "exit").then(() => {
        throw new Error(`Fixture worker exited before startup: ${output}`);
      }),
    ]);
    assert(address && typeof address.base === "string" && typeof address.fixtureBase === "string");
    return address;
  }
  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    const deadline = setTimeout(() => child?.kill("SIGKILL"), 35_000);
    deadline.unref();
    const [code] = await exited;
    clearTimeout(deadline);
    assert.equal(code, 0, output);
  }
  try {
    await checkBrowserWorker(token, await start(), async () => {
      await stop();
      return start();
    });
  } finally {
    try {
      await stop();
    } finally {
      for (const id of await readdir(dataDir))
        await rm(join("/tmp", `openmuse-downloads-${id}`), { recursive: true, force: true });
      await rm(dataDir, { recursive: true, force: true });
    }
  }
});

function logDelTitulo(title: string, prefijo: string): Record<string, unknown> {
  assert.ok(title.startsWith(prefijo), `unexpected page title: ${title}`);
  return JSON.parse(title.slice(prefijo.length)) as Record<string, unknown>;
}

test("real worker clicks the center of the ref bounding box and types through the keyboard", {
  timeout: 90_000,
}, async (t) => {
  const fixture = await createBrowserFixture();
  t.after(async () => {
    try {
      await fixture.close();
    } finally {
      assert.deepEqual(fixture.unexpected, []);
    }
  });
  const dataDir = await mkdtemp(join(tmpdir(), "openmuse-browser-geometry-"));
  const id = randomUUID();
  let browser: Awaited<ReturnType<typeof createBrowserManager>> | undefined;
  try {
    browser = await createBrowserManager({ dataDir }, fixture.createProxy);
    await browser.create(id, `${fixtureOrigin}/ref-target`);
    const snapshot = await browser.snapshot(id);
    const button = snapshot.elements.find(
      (element) => element.role === "button" && element.name === "Real target",
    );
    assert(button, "the snapshot must expose the off-screen button");
    const email = snapshot.elements.find(
      (element) => element.role === "textbox" && element.name === "Email",
    );
    assert(email, "the snapshot must expose the email field");

    // The button starts below the fold: the worker must scroll it into view
    // and click the real center of its bounding box, not run element.click().
    await browser.input(id, {
      type: "click",
      ref: button.ref,
      snapshotId: snapshot.snapshotId,
    });
    const clickLog = logDelTitulo((await browser.read(id)).title, "click:") as {
      trusted: boolean;
      x: number;
      y: number;
      centerX: number;
      centerY: number;
      ref: string;
    };
    assert.equal(clickLog.trusted, true, "click must be a real browser input event");
    assert.equal(clickLog.ref, button.ref);
    assert.ok(
      Math.abs(clickLog.x - clickLog.centerX) <= 1,
      `click x=${clickLog.x} is not the center x=${clickLog.centerX}`,
    );
    assert.ok(
      Math.abs(clickLog.y - clickLog.centerY) <= 1,
      `click y=${clickLog.y} is not the center y=${clickLog.centerY}`,
    );
    assert.ok(
      clickLog.centerY > 0 && clickLog.centerY < 800,
      `the element must be scrolled into the viewport (centerY=${clickLog.centerY})`,
    );
    t.diagnostic(`click by ref: ${JSON.stringify(clickLog)}`);

    // A non-editable element is rejected before any pointer or keyboard input.
    await assert.rejects(
      browser.input(id, {
        type: "text",
        ref: button.ref,
        snapshotId: snapshot.snapshotId,
        text: "nope",
      }),
      { code: "REF_NOT_ACTIONABLE" },
    );

    // Type focuses the real center and sends real keyboard input; the field
    // is pre-filled, so select-all must keep the replace semantics.
    await browser.input(id, {
      type: "text",
      ref: email.ref,
      snapshotId: snapshot.snapshotId,
      text: "after@example.test",
    });
    const inputLog = logDelTitulo((await browser.read(id)).title, "input:") as {
      trusted: boolean;
      value: string;
    };
    assert.equal(inputLog.trusted, true, "typing must be real keyboard input");
    assert.equal(inputLog.value, "after@example.test");
    t.diagnostic(`type by ref: ${JSON.stringify(inputLog)}`);
  } finally {
    try {
      await browser?.close();
    } finally {
      await rm(dataDir, { recursive: true, force: true });
      await rm(join("/tmp", `openmuse-downloads-${id}`), { recursive: true, force: true });
    }
  }
});

test("real worker refuses to click a ref whose center is covered", {
  timeout: 90_000,
}, async (t) => {
  const fixture = await createBrowserFixture();
  t.after(async () => {
    try {
      await fixture.close();
    } finally {
      assert.deepEqual(fixture.unexpected, []);
    }
  });
  const dataDir = await mkdtemp(join(tmpdir(), "openmuse-browser-covered-"));
  const id = randomUUID();
  let browser: Awaited<ReturnType<typeof createBrowserManager>> | undefined;
  try {
    browser = await createBrowserManager({ dataDir }, fixture.createProxy);
    await browser.create(id, `${fixtureOrigin}/covered-target`);
    const snapshot = await browser.snapshot(id);
    const button = snapshot.elements.find(
      (element) => element.role === "button" && element.name === "Covered target",
    );
    assert(button, "the snapshot must expose the covered button");
    await assert.rejects(
      browser.input(id, {
        type: "click",
        ref: button.ref,
        snapshotId: snapshot.snapshotId,
      }),
      { code: "REF_NOT_ACTIONABLE" },
    );
    assert.equal(
      (await browser.read(id)).title,
      fixtureTitle,
      "a covered target must not receive any click",
    );
  } finally {
    try {
      await browser?.close();
    } finally {
      await rm(dataDir, { recursive: true, force: true });
      await rm(join("/tmp", `openmuse-downloads-${id}`), { recursive: true, force: true });
    }
  }
});

test("real worker resolves ref+snapshotId to data-juxa-ref and fails closed", {
  timeout: 90_000,
}, async (t) => {
  const fixture = await createBrowserFixture();
  t.after(async () => {
    try {
      await fixture.close();
    } finally {
      assert.deepEqual(fixture.unexpected, []);
    }
  });
  const dataDir = await mkdtemp(join(tmpdir(), "openmuse-browser-refs-"));
  const id = randomUUID();
  let browser: Awaited<ReturnType<typeof createBrowserManager>> | undefined;
  try {
    browser = await createBrowserManager({ dataDir }, fixture.createProxy);
    await browser.create(id, `${fixtureOrigin}/snapshot`);

    const first = await browser.snapshot(id);
    const link = first.elements.find((element) => element.role === "link" && element.name === "Next page");
    assert(link, "the snapshot must expose the fixture link");
    const email = first.elements.find(
      (element) => element.role === "textbox" && element.name === "Email",
    );
    assert(email, "the snapshot must expose the fixture textbox");

    // Both fields are required together; invalid shapes never touch the page.
    await assert.rejects(browser.input(id, { type: "click", ref: link.ref }), {
      code: "INVALID_INPUT",
    });
    await assert.rejects(browser.input(id, { type: "click", snapshotId: first.snapshotId }), {
      code: "INVALID_INPUT",
    });
    await assert.rejects(
      browser.input(id, { type: "click", ref: "../etc/passwd", snapshotId: first.snapshotId }),
      { code: "INVALID_INPUT" },
    );

    // A stale snapshot or a foreign ref is fail-closed.
    await assert.rejects(
      browser.input(id, {
        type: "click",
        ref: link.ref,
        snapshotId: first.snapshotId - 1,
      }),
      { code: "SNAPSHOT_STALE" },
    );
    await assert.rejects(
      browser.input(id, {
        type: "click",
        ref: "e0000000000000000",
        snapshotId: first.snapshotId,
      }),
      { code: "REF_NOT_FOUND" },
    );

    // Click by ref navigates; the previous snapshot is invalid afterwards.
    await browser.input(id, {
      type: "click",
      ref: link.ref,
      snapshotId: first.snapshotId,
    });
    assert.equal((await browser.read(id)).text, "Another fixture page.");
    await assert.rejects(
      browser.input(id, {
        type: "click",
        ref: link.ref,
        snapshotId: first.snapshotId,
      }),
      { code: "SNAPSHOT_STALE" },
    );

    // Type by ref updates the field; the next snapshot observes the value.
    await browser.navigate(id, `${fixtureOrigin}/snapshot`);
    const second = await browser.snapshot(id);
    const emailSecond = second.elements.find(
      (element) => element.role === "textbox" && element.name === "Email",
    );
    assert(emailSecond);

    // Verbs that do not accept a ref, or extra coordinates, fail closed.
    await assert.rejects(
      browser.input(id, {
        type: "scroll",
        ref: emailSecond.ref,
        snapshotId: second.snapshotId,
      }),
      { code: "INVALID_INPUT" },
    );
    await assert.rejects(
      browser.input(id, {
        type: "click",
        ref: emailSecond.ref,
        snapshotId: second.snapshotId,
        x: 10,
        y: 10,
      }),
      { code: "INVALID_INPUT" },
    );
    await assert.rejects(
      browser.input(id, {
        type: "key",
        ref: emailSecond.ref,
        snapshotId: second.snapshotId,
        key: "F12",
      }),
      { code: "INVALID_INPUT" },
    );

    // Key by ref resolves the element; `tecla` is the harness wire alias.
    await browser.input(id, {
      type: "key",
      ref: emailSecond.ref,
      snapshotId: second.snapshotId,
      tecla: "Tab",
    });

    await browser.input(id, {
      type: "text",
      ref: emailSecond.ref,
      snapshotId: second.snapshotId,
      texto: "nuevo@example.test",
      enviar: false,
    });
    const third = await browser.snapshot(id);
    const emailThird = third.elements.find(
      (element) => element.role === "textbox" && element.name === "Email",
    );
    assert.equal(emailThird?.value, "nuevo@example.test");
  } finally {
    try {
      await browser?.close();
    } finally {
      await rm(dataDir, { recursive: true, force: true });
      await rm(join("/tmp", `openmuse-downloads-${id}`), { recursive: true, force: true });
    }
  }
});
