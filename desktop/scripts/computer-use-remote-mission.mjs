/**
 * Gives a throw-away daemon's account a mission and prints that mission's API token, which is what an
 * agent's process holds: the daemon reads the agent from it. Run while the daemon is up, on its home
 * (SQLite lets a second process in).
 *
 * Usage: node computer-use-remote-mission.mjs <orchestrator dir> <agent name> <user email>   (TIMON_HOME in the environment)
 */
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [dir, agent, email] = process.argv.slice(2);
if (!dir || !agent || !email || !process.env.TIMON_HOME) {
  console.error('usage: TIMON_HOME=<home> node computer-use-remote-mission.mjs <orchestrator dir> <agent> <email>');
  process.exit(2);
}
process.env.NODE_TEST_CONTEXT = 'computer-use-remote-e2e';
const url = (file) => pathToFileURL(join(resolve(dir), 'dist', file)).href;
const { dbApi } = await import(url('db.js'));
const { issueMissionApiToken } = await import(url('users/api-tokens.js'));
const user = dbApi.listUsers().find((candidate) => candidate.email === email);
if (!user) {
  console.error('unknown account');
  process.exit(1);
}
const mission = randomUUID();
dbApi.createMission(mission, agent, 'remote computer use e2e', undefined, user.id);
console.log(issueMissionApiToken(mission));
process.exit(0);
