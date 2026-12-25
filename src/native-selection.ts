import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);

// Electron apps and apps that hide their focused control may be asked to Copy. The clipboard is restored.
export async function readSelectedText(assetsPath: string, appPath: string): Promise<string> {
  const { stdout } = await execute(join(assetsPath, "read-selection"), [appPath], {
    encoding: "utf8",
    timeout: 800,
    maxBuffer: 4 * 1024 * 1024,
  });
  return stdout;
}
