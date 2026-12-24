import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);

// Never fall back to a simulated Copy. Some applications beep when no text is selected.
export async function readSelectedText(assetsPath: string, appPath: string): Promise<string> {
  const { stdout } = await execute(join(assetsPath, "read-selection"), [appPath], {
    encoding: "utf8",
    timeout: 800,
    maxBuffer: 4 * 1024 * 1024,
  });
  return stdout;
}
