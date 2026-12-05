// The video plugin's script steps, on its screen channel (kind screen; decisions.md 2026-11-24).
//
//   SHOW <image>             an image, full screen; the script carries on at once, the image stays
//   PLAY_VIDEO <video> [loop]  a video; the step lasts until it ends (loop: until stopped)
//   BLANK                    the idle picture, or black
//   DISPLAY ON | OFF         the display's power, over HDMI-CEC ([plugin.video] cec = true)
//
// Names are files (or folders: one file at random) under [plugin.video] mediaDir; "quote" a name with
// spaces; {sys.var.x} / {sys.time.x} placeholders are filled in. A video leaves the screen blank
// when it ends or is stopped; terminate "| OFF" blanks the screen when the sub-effect ends.

const FILE = '(?:"([^"]+)"|(\\S+))';

export const VIDEO_STEPS = [
  {
    kind: 'videoShow', keyword: 'SHOW', channelKinds: ['screen'], instant: true,
    help: { syntax: 'SHOW {image}', description: 'Show an image full screen (a folder: one of its images at random). The script carries on at once; the image stays until something replaces it.', args: { image: 'a file in the media folder, e.g. logo.png' } },
    parse(text, { StepError }) {
      const m = new RegExp(`^SHOW\\s+${FILE}$`, 'i').exec(text);
      if (!m) throw new StepError('expected SHOW <image> ("quote" a name with spaces)', 1);
      return { file: m[1] ?? m[2] };
    },
  },
  {
    kind: 'videoPlay', keyword: 'PLAY_VIDEO', channelKinds: ['screen'],
    help: { syntax: 'PLAY_VIDEO {video} [loop]', description: 'Play a video full screen (a folder: one at random). The step lasts until the video ends; with loop, until the sub-effect is stopped. Afterwards the screen is blank.', args: { video: 'a file in the media folder, e.g. intro.mp4' } },
    parse(text, { StepError }) {
      const m = new RegExp(`^PLAY_VIDEO\\s+${FILE}(?:\\s+(loop))?$`, 'i').exec(text);
      if (!m) throw new StepError('expected PLAY_VIDEO <video> [loop]', 1);
      return { file: m[1] ?? m[2], loop: Boolean(m[3]) };
    },
  },
  {
    kind: 'videoBlank', keyword: 'BLANK', channelKinds: ['screen'], instant: true,
    help: { syntax: 'BLANK', description: 'Blank the screen: the idle image ([plugin.video] idleImage), or black.', args: {} },
    parse(text, { StepError, word }) {
      if (text.length !== word.length) throw new StepError('BLANK takes no arguments', word.length + 2);
      return {};
    },
  },
  {
    kind: 'videoDisplay', keyword: 'DISPLAY', channelKinds: ['screen'], instant: true,
    help: { syntax: 'DISPLAY ON | DISPLAY OFF', description: 'Switch the display on (and to this input) or to standby, over HDMI-CEC. Needs [plugin.video] cec = true and a display that supports CEC.', args: {} },
    parse(text, { StepError }) {
      const m = /^DISPLAY\s+(ON|OFF)$/i.exec(text);
      if (!m) throw new StepError('expected DISPLAY ON or DISPLAY OFF', 1);
      return { on: m[1].toUpperCase() === 'ON' };
    },
  },
];

/** Executor runtimes: screen (screen.js) and cec(on) → Promise. */
export function videoRuntimes({ screen, cec }) {
  return {
    videoShow: { onEnter(run, step) { screen.show(run.interpolate(step.file)); } },
    videoBlank: { onEnter() { screen.blank(); } },
    videoDisplay: { onEnter(run, step) { cec(step.on); } },
    videoPlay: {
      onEnter(run, step) {
        const file = run.interpolate(step.file);
        const h = screen.play(file, { loop: step.loop });
        return {
          done: h.done.then((r) => (r.reason === 'error'
            ? { finish: 'error', log: { event: 'subeffect.error', fields: { reason: 'video', file, message: r.message } } }
            : { advance: true })),
          stop: () => h.stop(),
        };
      },
    },
  };
}
