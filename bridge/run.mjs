import { resolveStudentProfile } from '../setup/lists.mjs';
import configModule from '../src/config.cjs';
import persistence from '../src/persistence.cjs';
import { projection } from './records.mjs';
import { ticktick } from './ticktick.mjs';
import { publishMirror } from './publish.mjs';
import { rejectionJournal } from './rejection.mjs';

async function run() {
  const {storage} = configModule.configuration(process.env);
  const {state} = await persistence.loadState(storage);
  if (!state) throw Error('school_snapshot_not_initialized');
  const token = process.env.TICKTICK_TOKEN;
  const profile = await resolveStudentProfile(token, JSON.parse(process.env.STUDENT_PROFILE));
  if (state.timezone !== profile.timezone) throw Error('school_profile_timezone_conflict');
  const net = ticktick(token,profile.projects);
  const plan = projection(state);
  const receipt = await publishMirror(net,profile.projects,plan,{journal:rejectionJournal(process.env),stopAt:Date.now()+12*60*1000});
  if (!receipt.ready) {console.log(JSON.stringify(receipt)); return;}
  console.log(JSON.stringify({ready:receipt.ready,sources:receipt.sources,calendarDays:receipt.calendarDays,
    changed:receipt.changed}));
}
run().catch(error=>{
  // Node and remote errors can include sensitive JSON. Only disclose this program's fixed diagnostic codes.
  const reason = typeof error.message === 'string' && /^[a-z][a-z0-9_]{1,70}$/.test(error.message) ? error.message : 'publish_failed';
  console.error(reason); process.exitCode=1;
});
