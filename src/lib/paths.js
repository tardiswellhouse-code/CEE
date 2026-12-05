// Where an install lives (decisions.md 2026-11-25). The engine is a folder inside the install's folder:
//   <baseDir>/engine   this code          <baseDir>/config   plugins.ini, mappings.ini, fan.ini
//   <baseDir>/sounds, plugins, web, media, out              (relative paths in the config count from baseDir)
// The default baseDir is the folder that holds the engine's folder, wherever that is.
// .gitignore keeps a checkout's own sounds/, plugins/, state/, out/, web/, media/ out of the repo.

import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ENGINE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
// An install has <base>/config beside <base>/engine. A development checkout doesn't (its parent may be
// anything), so there the checkout itself is the base.
export const DEFAULT_BASE_DIR = existsSync(path.join(path.dirname(ENGINE_ROOT), 'config')) ? path.dirname(ENGINE_ROOT) : ENGINE_ROOT;

/** p if absolute, else p inside base. '' stays ''. */
export function underBase(base, p) {
  if (!p) return p;
  return path.isAbsolute(p) || p.startsWith('/') ? p : path.join(base, p);
}

/** /etc/cee/secrets.ini — or /etc/tardis/secrets.ini on an install from before the rename that hasn't moved it yet. */
export function defaultSecretsFile(exists = existsSync) {
  const cee = '/etc/cee/secrets.ini';
  const old = '/etc/tardis/secrets.ini';
  return !exists(cee) && exists(old) ? old : cee;
}

/** The names the web pages answer to besides their address: this machine's name and name.local. */
export function defaultHostnames(name = os.hostname()) {
  const n = String(name).toLowerCase().replace(/\.local$/, '');
  return n ? [n, `${n}.local`] : [];
}
