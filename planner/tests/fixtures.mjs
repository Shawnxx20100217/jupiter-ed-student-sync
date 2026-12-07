import { studentProfile } from '../profile.mjs';
import { readCloudMarker as marker } from '../plan.mjs';
export const profile = studentProfile({
  projects:{source:'fake-origins',calendar:'fake-calendar',feedback:'fake-feedback',school:'fake-school',toefl:'fake-toefl',sat:'fake-sat'},
  timezone:'Asia/Shanghai',dailyMinutes:[60,60,60,60,60,60,60],dayEnd:'22:00',timetable:'Synthetic class schedule'
});
export const IDS = profile.projects;
export const readCloudMarker = task => marker(task,IDS);
