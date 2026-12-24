// Cross-runtime mutex for settings writes. The kernel drops the lock when its descriptor closes,
// including when the owning process or worker dies, so there is no stale state to recover.
import { closeSync, constants, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { ServiceError } from "./service";

// Darwin's O_EXLOCK, which Node does not export. The extension supports macOS only.
const O_EXLOCK = 0x20;
const busy = "Settings are busy. Nothing was changed. Try again.";
const failed = "Could not lock settings. Nothing was changed. Try again.";

// Only waiting is bounded. A holder is never timed out, so its late write cannot clobber a newer one.
export async function withSettingsLock<T>(directory: string, task: () => Promise<T>, timeout = 5000) {
  // The lock file stays empty and is never removed: unlinking it would allow two holders.
  const flags = constants.O_RDWR | constants.O_CREAT | constants.O_NONBLOCK | O_EXLOCK;
  const deadline = Date.now() + timeout;
  let fd: number;
  for (;;) {
    try {
      mkdirSync(directory, { recursive: true });
      fd = openSync(join(directory, "settings.lock"), flags, 0o600);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw new ServiceError(failed);
      if (Date.now() >= deadline) throw new ServiceError(busy);
      await sleep(20);
    }
  }
  try {
    return await task();
  } finally {
    closeSync(fd);
  }
}
