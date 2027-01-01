import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadGrants() {
	const result = await esbuild.build({
		entryPoints: ['src/server/loadGrants.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

describe('server/loadGrants loadGrantStats and openLoadChannel', () => {
	test('reports zeroed stats initially and accepts a channel from a served client', async () => {
		const { loadGrantStats, servedLoadClient, openLoadChannel } =
			await loadGrants();

		assert.deepEqual(loadGrantStats(), {
			channels: 0,
			grants: 0,
			waiting: 0,
			spent: 0,
			served: 0,
			challenges: 0,
		});

		servedLoadClient('client-1');
		const mc = new MessageChannel();
		try {
			const accepted = openLoadChannel('client-1', mc.port1);
			assert.equal(accepted, true);
			const stats = loadGrantStats();
			assert.equal(stats.served, 1);
			assert.equal(stats.channels, 1);
			assert.equal(stats.challenges, 0);
		} finally {
			mc.port1.close();
			mc.port2.close();
		}
	});

	test('challenges an unserved client when opening a channel without a matching nonce', async () => {
		const { loadGrantStats, openLoadChannel } = await loadGrants();
		const origSelf = globalThis.self;
		const posted = [];
		globalThis.self = {
			clients: {
				get: async (id) => ({
					postMessage: (msg) => posted.push({ id, msg }),
				}),
			},
		};
		const mc = new MessageChannel();
		try {
			const accepted = openLoadChannel('unserved-client', mc.port1);
			assert.equal(accepted, false);
			const stats = loadGrantStats();
			assert.equal(stats.channels, 0);
			assert.equal(stats.challenges, 1);
		} finally {
			mc.port1.close();
			mc.port2.close();
			if (origSelf === undefined) delete globalThis.self;
			else globalThis.self = origSelf;
		}
	});
});
