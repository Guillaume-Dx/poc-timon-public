/**
 * Starts one real daemon (orchestrator/dist) for desktop/scripts/computer-use-remote-e2e.mjs.
 *
 * The remote-computer channel lives in the Machines plugin, which is sold: no licence can be issued
 * for a throw-away home. So this launcher sets the same test-runner marker the unit tests run under,
 * which makes the build accept a stand-in paid licence for THIS process only. That marker also
 * pins the paths to the temporary TIMON_HOME it is given and keeps the update check, the telemetry
 * and the user's keyring out of the run, which is what a throw-away daemon wants anyway.
 *
 * Usage: node computer-use-remote-daemon.mjs <orchestrator dir>  (TIMON_HOME and PORT in the environment)
 */
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const orchestrator = resolve(process.argv[2] ?? '');
const home = process.env.TIMON_HOME;
if (!home || !process.env.PORT) {
  console.error('TIMON_HOME and PORT are required: this launcher only runs a throw-away daemon.');
  process.exit(2);
}
// Judged once, when the licence modules load: set before the first import.
process.env.NODE_TEST_CONTEXT = 'computer-use-remote-e2e';
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const url = (file) => pathToFileURL(join(orchestrator, 'dist', file)).href;
const { setLicenseState } = await import(url('license/runtime.js'));
setLicenseState({
  status: 'valid', reason: null, plan: 'E2E', planId: 'e2e', edition: 'expert',
  lifetime: true, modules: '*', plugins: '*', users: null, expiresAt: null,
  subscriptionExpiresAt: null, paymentStatus: 'active', offlineSince: null,
});
await import(url('index.js'));
