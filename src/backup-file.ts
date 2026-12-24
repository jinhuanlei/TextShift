// Local backup file I/O. A backup holds plaintext API keys, so messages here never quote content.
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, open, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { ServiceError } from "./service";

export const maxBackupBytes = 5 * 1024 * 1024;

export async function readBackupFile(path: string) {
  try {
    // O_NONBLOCK keeps a named pipe from hanging the open before the file type is checked.
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (info.isFile() && info.size <= maxBackupBytes) return await file.readFile("utf8");
    } finally {
      await file.close();
    }
  } catch {
    throw new ServiceError("Could not read the file. Choose it again.");
  }
  throw new ServiceError("Choose a TextShift backup file smaller than 5 MB.");
}

// The complete file appears under its final name at once, or not at all.
export async function writeBackupFile(directory: string, text: string, linkFile = link, openFile = open) {
  if (Buffer.byteLength(text, "utf8") > maxBackupBytes) {
    throw new ServiceError(
      "The backup is larger than 5 MB and could not be imported again. Nothing was saved.",
    );
  }
  const stamp = new Date().toISOString().slice(0, 19).replaceAll(":", "-");
  const path = join(directory, `textshift-backup-${stamp}-${randomUUID().slice(0, 8)}.json`);
  const partial = `${path}.partial`;
  // Only remove a temporary file that this call created.
  let owned = false;
  try {
    if (!(await stat(directory)).isDirectory()) throw new Error();
    const file = await openFile(partial, "wx", 0o600);
    owned = true;
    try {
      // Some volumes ignore the requested mode, so check it before any secret is written.
      if ((await file.stat()).mode & 0o077) {
        throw new ServiceError(
          "This folder cannot keep the backup private. Choose a folder on your Mac's disk.",
        );
      }
      await file.writeFile(text, "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    try {
      // A hard link never replaces an existing file.
      await linkFile(partial, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw error;
      // Volumes without hard links, such as exFAT: reserve the name, then replace our own placeholder.
      await (await open(path, "wx", 0o600)).close();
      try {
        await rename(partial, path);
      } catch (failure) {
        await rm(path, { force: true });
        throw failure;
      }
    }
  } catch (error) {
    if (owned) await rm(partial, { force: true }).catch(() => {});
    if (error instanceof ServiceError) throw error;
    throw new ServiceError("Could not save the backup. Choose a writable folder and try again.");
  }
  // The backup is already complete, so a leftover temporary name must not report a failure.
  await rm(partial, { force: true }).catch(() => {});
  return path;
}
