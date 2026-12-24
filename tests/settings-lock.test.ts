import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { constants } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withSettingsLock } from "../src/settings-lock";

async function temporary(run: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "textshift-lock-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("A held lock times out a waiter without running it, and a failed task releases it", () =>
  temporary(async (directory) => {
    let release = () => {};
    let entered = () => {};
    const inside = new Promise<void>((resolve) => (entered = resolve));
    const holder = withSettingsLock(directory, () => {
      entered();
      return new Promise<void>((resolve) => (release = resolve));
    });
    await inside;
    let ran = false;
    await assert.rejects(
      withSettingsLock(directory, async () => void (ran = true), 50),
      /busy/,
    );
    assert.equal(ran, false);
    release();
    await holder;
    await assert.rejects(
      withSettingsLock(directory, async () => {
        throw new Error("boom");
      }),
      /boom/,
    );
    assert.equal(await withSettingsLock(directory, async () => "free", 0), "free");
    assert.equal(await readFile(join(directory, "settings.lock"), "utf8"), "");
  }));

test("A killed holder leaves no stale lock", () =>
  temporary(async (directory) => {
    const flags = constants.O_RDWR | constants.O_CREAT | constants.O_NONBLOCK | 0x20;
    const path = JSON.stringify(join(directory, "settings.lock"));
    const child = spawn(process.execPath, [
      "-e",
      `require("fs").openSync(${path}, ${flags}, 0o600); console.log(); setInterval(() => {}, 1000)`,
    ]);
    try {
      await once(child.stdout, "data");
      await assert.rejects(
        withSettingsLock(directory, async () => {}, 0),
        /busy/,
      );
    } finally {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
    assert.equal(await withSettingsLock(directory, async () => "free", 0), "free");
  }));
