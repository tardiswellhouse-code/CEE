// Web UI style (decisions.md 2026-11-19): the name in the page header and a background image.
//
// Kept in [plugin.web] styleDir (default ~/tardis/web, on the Samba share): style.json plus the
// images. Saving from /style writes style.json (temp + fsync + rename) and takes effect on the next
// page load — no engine restart, it is only how the pages look. Images can be dropped into the
// folder over Samba or uploaded from /style.
//
//   style.json  { "title": "...", "background": "<file in styleDir>" | "", "mode": "tile" | "cover",
//                 "opacity": 0.2–1 (how solid the boxes are over the background) }
//   title ""    → the engine's [engine] name

import { mkdir, readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from '../lib/atomicWrite.js';

export const IMAGE_MAX = 5 * 1024 * 1024;
export const TITLE_MAX = 60;
export const MODES = ['tile', 'cover'];
export const OPACITY_MIN = 0.2;
export const OPACITY_DEFAULT = 0.6;
const opacityOk = (v) => typeof v === 'number' && Number.isFinite(v) && v >= OPACITY_MIN && v <= 1;
const TYPES = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp' };
// A plain file name in styleDir: no path separators, no leading dot, a known image extension.
const IMAGE_RE = /^[A-Za-z0-9_][A-Za-z0-9 _.-]{0,79}\.(jpe?g|png|gif|webp)$/i;

export class StyleError extends Error {
  constructor(message) {
    super(message);
    this.name = 'StyleError';
  }
}

export const imageType = (name) => (IMAGE_RE.test(name) ? TYPES[path.extname(name).toLowerCase()] : null);

/** Does the buffer start like the image type its name claims? (an upload is checked, not trusted) */
function looksLike(type, b) {
  if (type === 'image/jpeg') return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  if (type === 'image/png') return b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (type === 'image/gif') return b.toString('ascii', 0, 4) === 'GIF8';
  if (type === 'image/webp') return b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP';
  return false;
}

/**
 * @param {{dir: string, defaultTitle: string, logger: object}} o
 */
export function createStyleService({ dir, defaultTitle, logger }) {
  const file = path.join(dir, 'style.json');

  async function raw() {
    try {
      const v = JSON.parse(await readFile(file, 'utf8'));
      return v && typeof v === 'object' ? v : {};
    } catch (err) {
      if (err.code !== 'ENOENT') logger.warn('web.styleUnreadable', { file, message: err.message });
      return {};
    }
  }

  async function images() {
    try {
      return (await readdir(dir)).filter((n) => imageType(n)).sort((a, b) => a.localeCompare(b));
    } catch {
      return [];
    }
  }

  /** What the pages apply: title (never empty), background (a file that exists, or ''), mode. */
  async function get() {
    const v = await raw();
    const list = await images();
    const title = typeof v.title === 'string' && v.title.trim() ? v.title.trim().slice(0, TITLE_MAX) : defaultTitle;
    const background = typeof v.background === 'string' && list.includes(v.background) ? v.background : '';
    const mode = MODES.includes(v.mode) ? v.mode : 'tile';
    const opacity = opacityOk(v.opacity) ? v.opacity : OPACITY_DEFAULT;
    return { opacity, title, titleSet: Boolean(typeof v.title === 'string' && v.title.trim()), defaultTitle, background, mode, images: list };
  }

  async function save(body) {
    const title = body.title === undefined ? '' : body.title;
    if (typeof title !== 'string' || title.length > TITLE_MAX || /[\u0000-\u001f<>]/.test(title)) {
      throw new StyleError(`title: up to ${TITLE_MAX} characters, no < > or control characters`);
    }
    const background = body.background ?? '';
    if (typeof background !== 'string' || (background && !(await images()).includes(background))) {
      throw new StyleError(`background: no image ${JSON.stringify(background)} in ${dir}`);
    }
    const mode = body.mode ?? 'tile';
    if (!MODES.includes(mode)) throw new StyleError(`mode: one of ${MODES.join(', ')}`);
    const opacity = body.opacity ?? OPACITY_DEFAULT;
    if (!opacityOk(opacity)) throw new StyleError(`opacity: ${OPACITY_MIN} to 1`);
    await mkdir(dir, { recursive: true });
    await writeFileAtomic(file, `${JSON.stringify({ title: title.trim(), background, mode, opacity: Math.round(opacity * 100) / 100 }, null, 2)}\n`);
    logger.info('web.styleSaved', { title: title.trim() || `(${defaultTitle})`, background, mode, opacity });
    return get();
  }

  /** → { type, data } or null (not a valid image name / not there). */
  async function readImage(name) {
    const type = imageType(name);
    if (!type) return null;
    const p = path.join(dir, name);
    try {
      const st = await stat(p);
      if (!st.isFile() || st.size > IMAGE_MAX) return null;
      return { type, data: await readFile(p), mtimeMs: st.mtimeMs };
    } catch {
      return null;
    }
  }

  async function saveImage(name, data) {
    const type = imageType(name);
    if (!type) throw new StyleError('image name: letters, digits, space . _ - and a .jpg / .png / .gif / .webp extension');
    if (!data.length || data.length > IMAGE_MAX) throw new StyleError(`image: 1 byte to ${IMAGE_MAX / 1048576} MB`);
    if (!looksLike(type, data)) throw new StyleError(`image: the file isn't a ${type.slice(6).toUpperCase()}`);
    await mkdir(dir, { recursive: true });
    await writeFileAtomic(path.join(dir, name), data);
    logger.info('web.styleImage', { name, bytes: data.length });
    return get();
  }

  return { get, save, readImage, saveImage, dir };
}
