import assert from "node:assert/strict";
import { mkdtemp, open, readdir, readFile, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { TestContext } from "node:test";
import { maxBackupBytes, readBackupFile, writeBackupFile } from "../src/backup-file";

const content = '{"apiKey":"sk-test-fake"}\n';

async function folder(t: TestContext) {
  const path = await mkdtemp(join(tmpdir(), "textshift-backup-"));
  t.after(() => rm(path, { recursive: true }));
  return path;
}

test("A backup is written whole, private, and never over another one", async (t) => {
  const directory = await folder(t);
  const unsupported = async () => {
    throw Object.assign(new Error(), { code: "ENOTSUP" });
  };
  const paths = [
    await writeBackupFile(directory, content),
    await writeBackupFile(directory, content),
    await writeBackupFile(directory, content, unsupported),
  ];
  assert.equal((await readdir(directory)).length, 3);
  for (const path of paths) {
    assert.equal(await readBackupFile(path), content);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
  }
});

test("A failed write leaves nothing and keeps the existing file", async (t) => {
  const directory = await folder(t);
  let target = "";
  const taken = async (_: unknown, path: unknown) => {
    target = String(path);
    await writeFile(target, "existing");
    throw Object.assign(new Error(), { code: "EEXIST" });
  };
  await assert.rejects(writeBackupFile(directory, content, taken), /Could not save/);
  assert.equal(await readFile(target, "utf8"), "existing");
  assert.equal((await readdir(directory)).length, 1);
  await assert.rejects(writeBackupFile(join(directory, "missing"), content), /Could not save/);
  await assert.rejects(writeBackupFile(target, content), /Could not save/);
});

test("The size limit counts UTF-8 bytes, so every export can be imported", async (t) => {
  const directory = await folder(t);
  const largest = "é".repeat(maxBackupBytes / 2);
  const tooLarge = `${largest}é`;
  assert.ok(tooLarge.length < maxBackupBytes);
  await assert.rejects(writeBackupFile(directory, tooLarge), /larger than 5 MB/);
  assert.deepEqual(await readdir(directory), []);
  assert.equal(await readBackupFile(await writeBackupFile(directory, largest)), largest);
});

test("A temporary file owned by someone else is not removed", async (t) => {
  const directory = await folder(t);
  let taken = "";
  const collide: typeof open = async (path, flags, mode) => {
    taken = String(path);
    await writeFile(taken, "unowned");
    return open(path, flags, mode);
  };
  await assert.rejects(writeBackupFile(directory, content, undefined, collide), /Could not save/);
  assert.equal(await readFile(taken, "utf8"), "unowned");
});

test("Nothing secret is written to a file that is not private", async (t) => {
  const directory = await folder(t);
  let writes = 0;
  const exposed: typeof open = async (path, flags, mode) => {
    const file = await open(path, flags, mode);
    await file.chmod(0o644);
    t.mock.method(file, "writeFile", async () => void writes++);
    return file;
  };
  await assert.rejects(
    writeBackupFile(directory, content, undefined, exposed),
    /cannot keep the backup private/,
  );
  assert.equal(writes, 0);
  assert.deepEqual(await readdir(directory), []);
});

test("Only a regular file of a reasonable size is read", async (t) => {
  const directory = await folder(t);
  const large = join(directory, "large.json");
  await writeFile(large, "");
  await truncate(large, maxBackupBytes + 1);
  await assert.rejects(readBackupFile(large), /smaller than 5 MB/);
  await assert.rejects(readBackupFile(directory), /smaller than 5 MB/);
  await assert.rejects(readBackupFile(join(directory, "missing.json")), /Could not read/);
});
