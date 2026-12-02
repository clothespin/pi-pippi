/**
 * On-disk bridge state: which pippi to reconnect to, and the daily output
 * token counter (REFERENCE.md requires tokens_today to survive restarts and
 * reset at local midnight).
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { PersistedState, StateStore } from "./bridge.ts";
import { sanitizeTag } from "./protocol.ts";

export function defaultStateDir(): string {
  const base =
    process.env.PI_PIPPI_STATE_DIR ??
    // "pi-buddy" is a storage key, not a brand: the directory holds state.json with
    // the remembered device, the local-midnight token counter, the approvals policy
    // and the /pippi off flag, and a renamed directory silently resets all of it.
    path.join(process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), ".cache"), "pi-buddy");
  return base;
}

export class FileStateStore implements StateStore {
  private readonly file: string;
  private cache?: PersistedState;

  constructor(file: string = path.join(defaultStateDir(), "state.json")) {
    this.file = file;
  }

  get path(): string {
    return this.file;
  }

  load(): PersistedState {
    if (this.cache) return { ...this.cache };
    try {
      const raw = fs.readFileSync(this.file, "utf8");
      const parsed = JSON.parse(raw) as PersistedState;
      this.cache = parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      this.cache = {};
    }
    return { ...this.cache };
  }

  save(patch: PersistedState): void {
    const next = { ...this.load(), ...patch };
    this.cache = next;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      // Write-then-rename so a crash mid-save cannot leave truncated JSON.
      const temp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
      fs.renameSync(temp, this.file);
    } catch {
      // State persistence is best-effort: never break a session over it.
    }
  }
}

/** Owner first name: explicit env, then git identity, then the login name. */
export function guessOwner(): string | undefined {
  const explicit = process.env.PI_PIPPI_OWNER;
  if (explicit) return explicit.trim().split(/\s+/)[0];
  try {
    const name = execFileSync("git", ["config", "--get", "user.name"], {
      encoding: "utf8",
      timeout: 1000,
    }).trim();
    if (name) return name.split(/\s+/)[0];
  } catch {
    // no git / no identity
  }
  const user = process.env.USER ?? process.env.USERNAME ?? os.userInfo?.().username;
  return user ? user.replace(/^\/?home\/?/, "").split(/[\\/]/).pop() : undefined;
}

/**
 * Which pi window this is, as the pet can spell it: the working directory's
 * name, since that is what a person running several windows thinks in. Two
 * windows open in the same project get the same tag, which is honest -- the wire
 * has nothing better to say about them -- and PI_PIPPI_TAG / `/pippi tag <name>`
 * is how you tell them apart. Falls back to "pi" for a directory the device font
 * cannot draw (/ or a CJK path).
 */
export function guessSessionTag(): string {
  return sanitizeTag(process.env.PI_PIPPI_TAG ?? path.basename(process.cwd())) || "pi";
}
