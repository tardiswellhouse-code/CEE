// The file plugin's commands on the file conduit (decisions.md 2026-11-17):
//   WRITE_FILE name=<file> text=<text>    replace the file (temp + fsync + rename: never half-written)
//   APPEND_FILE name=<file> text=<text>   add the text as a line
// Files live in [plugin.file] writeDir (default ~/tardis/out — on the share, so the PC can read
// them); a plain file name, never a path, so a script can't touch anything else.
// {sys.var.x} / {sys.time.x} placeholders in the text.

import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from '../../lib/atomicWrite.js';
import { checkPlaceholders, keyFields } from '../placeholders.js';

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const step = (keyword, kind, description) => ({
  kind, keyword, channelKinds: ['file'], instant: true,
  help: { syntax: `${keyword} name={file} text={text}`, description, args: { file: 'a file name in writeDir, e.g. status.txt', text: 'text' } },
  parse(text, { StepError, refs }) {
    const f = keyFields(text, keyword, ['name', 'text'], StepError);
    if (!f.name || f.text === undefined) throw new StepError(`expected ${keyword} name=<file> text=<text>`, 1);
    if (!NAME.test(f.name) || f.name.includes('..')) {
      throw new StepError(`${keyword}: '${f.name}' must be a plain file name (letters, digits, . _ -), not a path`, 1);
    }
    checkPlaceholders(f.text, { StepError, refs }, keyword);
    return { name: f.name, content: f.text }; // (step.text is the step's own source)
  },
});

export const FILE_STEPS = [
  step('WRITE_FILE', 'writeFile', 'Replace a file in writeDir with the text (written safely: never half a file).'),
  step('APPEND_FILE', 'appendFile', 'Add the text as a new line at the end of a file in writeDir.'),
];

export function fileRuntimes({ writeDir, simulate, logger }) {
  let made = false;
  const target = async (name) => {
    if (!made) {
      await mkdir(writeDir, { recursive: true });
      made = true;
    }
    return path.join(writeDir, name);
  };
  const run = (append) => ({
    onEnter(r, s) {
      const text = r.interpolate(s.content);
      if (simulate) return void logger.info('file.write', { name: s.name, append, simulated: true, bytes: text.length });
      (async () => {
        const file = await target(s.name);
        if (append) await appendFile(file, `${text}\n`);
        else await writeFileAtomic(file, `${text}\n`);
        logger.debug('file.write', { file, append });
      })().catch((err) => r.log('error', 'file.writeFailed', { name: s.name, message: err.message }));
    },
  });
  return { writeFile: run(false), appendFile: run(true) };
}
