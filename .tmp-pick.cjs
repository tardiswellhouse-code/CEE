const fs = require('fs');
let s = fs.readFileSync('src/effects/audio.js', 'utf8');
const a = `  const resolvePath = (p) => (path.isAbsolute(p) || p.startsWith('/') ? p : path.join(soundDir, p));

  async function pickFile(step) {
    const p = resolvePath(step.path);
    if (!step.isDir) return p;
    const wavs = (await readdir(p)).filter((f) => /\.wav$/i.test(f));
    if (!wavs.length) throw new Error(\`no .wav files in \${p}\`);
    return path.join(p, wavs[Math.floor(Math.random() * wavs.length)]);
  }
`;
if (!s.includes(a)) throw new Error('pickFile not found');
s = s.replace(a, '  const pickFile = (step) => pickSoundFile(step, soundDir);\n');
s = s.replace('/** Duration of a PCM WAV file', `/** The file a PLAY step means: its path (relative to soundDir), or a random .wav in a directory. */
export async function pickSoundFile(step, soundDir = '') {
  const p = path.isAbsolute(step.path) || step.path.startsWith('/') ? step.path : path.join(soundDir, step.path);
  if (!step.isDir) return p;
  const wavs = (await readdir(p)).filter((f) => /\.wav$/i.test(f));
  if (!wavs.length) throw new Error(\`no .wav files in \${p}\`);
  return path.join(p, wavs[Math.floor(Math.random() * wavs.length)]);
}

/** Duration of a PCM WAV file`);
fs.writeFileSync('src/effects/audio.js', s);
