// Built-in plugin script steps, registered with the script parser before any config is parsed
// (the loader calls this; so do tests that parse scripts directly). Idempotent.

import { registerStep, registerChannelKindSteps } from '../core/scriptParser.js';
import { SIP_STEPS } from './sip/steps.js';
import { EMAIL_STEPS } from './email/steps.js';
import { FILE_STEPS } from './file/steps.js';
import { SYSLOG_STEPS } from './syslog/steps.js';
import { HTTP_STEPS } from './http/steps.js';
import { VIDEO_STEPS } from './video/steps.js';
import { MQTT_STEPS } from './mqtt/steps.js';

let done = false;
export function registerBuiltinSteps() {
  registerChannelKindSteps('phone', { extra: ['play'] }); // a phone channel: PLAY into its call
  registerChannelKindSteps('email');
  registerChannelKindSteps('file');
  registerChannelKindSteps('syslog');
  registerChannelKindSteps('rest');
  registerChannelKindSteps('screen'); // the video plugin's screen channel
  registerChannelKindSteps('mqtt');
  if (done) return;
  done = true;
  for (const def of [...SIP_STEPS, ...EMAIL_STEPS, ...FILE_STEPS, ...SYSLOG_STEPS, ...HTTP_STEPS, ...VIDEO_STEPS, ...MQTT_STEPS]) registerStep(def);
}
