import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";

export const envFile = ".env.m4.local";

// Read only by opt-in developer commands (test:m4 and a cloud eval). Never log the values.
export function readEnvFile() {
  const stat = lstatSync(envFile);
  if (!stat.isFile() || stat.mode & 0o077 || stat.uid !== process.getuid?.()) throw new Error("unsafe");
  // Exits non-zero for tracked or unignored files.
  execFileSync("git", ["check-ignore", "-q", envFile], { stdio: "ignore" });
  return parseEnv(readFileSync(envFile, "utf8")) as Record<string, string | undefined>;
}

export const envFileRule = `${envFile} must be a Git-ignored regular file that only you can read (chmod 600).`;
