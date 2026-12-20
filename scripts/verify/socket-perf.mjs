// Read-only local daemon benchmark. No GUI actions, model calls or CLI fallback.
// node scripts/verify/socket-perf.mjs [dist ...]
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getDaemonStatus } from '../../dist/src/client.js';

const { socketPath, running } = await getDaemonStatus();
assert.ok(running && socketPath, 'Start the local driver first');
const builds = process.argv.slice(2);
for (const build of builds.length ? builds : ['dist']) {
	const { callDaemon, closeDaemonConnection } = await import(pathToFileURL(resolve(build, 'src/daemon.js')));
	for (const width of [1, 4]) {
		const samples = [];
		let version;
		try {
			for (let i = 0; i < 110; i++) {
				const start = performance.now();
				const results = await Promise.all(Array.from({ length: width }, () => callDaemon(socketPath, 'get_config')));
				if (i >= 10) samples.push(performance.now() - start);
				for (const result of results) {
					assert.ok(result?.structuredContent?.version && !result.isError);
					version = result.structuredContent.version;
				}
			}
		} finally {
			closeDaemonConnection();
		}
		samples.sort((a, b) => a - b);
		console.log({ build, version, width, bursts: samples.length, median_ms: +samples[49].toFixed(3), p95_ms: +samples[94].toFixed(3) });
	}
}
