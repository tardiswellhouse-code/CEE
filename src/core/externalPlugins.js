// Third-party plugins (engine v2 item 5; docs/plugins.md). Each lives in its own folder under
// [engine] pluginDir (default ~/tardis/plugins — on the Samba share by owner decision, 2026-11-17 and 2026-11-25
// 2026-11-17):
//   <pluginDir>/<id>/plugin.json   { id, name, version, apiVersion, description }
//   <pluginDir>/<id>/index.js      export const plugin = { …manifest… }; export function create(ctx)
// plugin.json is read without running any code; index.js is imported only when its
// [plugin.<id>] section says enabled = true (a disabled plugin is never loaded).

import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { f } from './schema.js';

const ID = /^[a-z][a-z0-9_-]*$/;
export const API_VERSION = 1;

/** Installed plugins: [{ id, name, version, apiVersion, description, dir, problem? }]. */
export async function scanPluginDir(dir) {
  let names;
  try {
    names = await readdir(dir);
  } catch {
    return []; // no plugin folder: nothing installed
  }
  const out = [];
  for (const n of names.sort()) {
    const folder = path.join(dir, n);
    if (!(await stat(folder).catch(() => null))?.isDirectory()) continue;
    let info;
    try {
      info = JSON.parse(await readFile(path.join(folder, 'plugin.json'), 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') continue; // not a plugin folder
      out.push({ id: n, name: n, dir: folder, problem: `plugin.json: ${err.message}` });
      continue;
    }
    const problem = !ID.test(info.id ?? '') ? `plugin.json: id '${info.id}' must be lower case letters, digits, - and _`
      : info.id !== n ? `plugin.json: id '${info.id}' does not match its folder '${n}'`
        : info.apiVersion !== API_VERSION ? `plugin.json: plugin API ${info.apiVersion}; this engine speaks ${API_VERSION}` : null;
    out.push({ id: info.id ?? n, name: info.name ?? n, version: String(info.version ?? ''), apiVersion: info.apiVersion,
      description: info.description ?? '', dir: folder, ...(problem ? { problem } : {}) });
  }
  return out;
}

/** Import an installed plugin's code. Throws an Error saying what is wrong. No permission check: where plugins
 * come from and who may write the folder is the owner's choice (decisions.md 2026-11-25). */
export async function importPlugin(info) {
  const file = path.join(info.dir, 'index.js');
  let mod;
  try {
    mod = await import(pathToFileURL(file).href);
  } catch (err) {
    throw new Error(`could not load ${file}: ${err.message}`);
  }
  if (!mod.plugin || typeof mod.create !== 'function') throw new Error(`${file} must export plugin = { … } and create(ctx)`);
  if (mod.plugin.id !== info.id) throw new Error(`${file}: plugin.id '${mod.plugin.id}' does not match plugin.json '${info.id}'`);
  if (mod.plugin.apiVersion !== API_VERSION) throw new Error(`${file}: plugin API ${mod.plugin.apiVersion}; this engine speaks ${API_VERSION}`);
  return mod;
}

/** Stand-in manifest for a plugin whose code isn't loaded: only `enabled` is known. */
export function stubManifest(info) {
  return { id: info.id, name: info.name, apiVersion: API_VERSION, external: true, opaque: true, version: info.version,
    description: info.description, schema: { fields: { enabled: f.bool({ default: false }) } } };
}
