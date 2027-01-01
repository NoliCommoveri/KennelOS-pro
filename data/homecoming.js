// homecoming.js — a dog of hers that wasn't home yet (vocab.isNotHomeYet) has come home:
// the dog page's Home now and Today's "expected home" nudge. It lives with her from now
// on, and its history gets a Came home milestone.
import { dogRepo } from './dogRepo.js';
import { eventRepo } from './eventRepo.js';
import { todayYMD } from './dateUtils.js';

export async function dogIsHome(dogId, today = todayYMD()) {
  const dog = await dogRepo.update(dogId, { lives_with_contact_id: null, lives_with_reason: null, expected_home_date: null });
  await eventRepo.create({ subject_type: 'dog', subject_id: dogId, event_type: 'milestone', event_date: today, title: 'Came home', details: {} });
  return dog;
}
