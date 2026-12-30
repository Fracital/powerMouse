import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadServiceWorkerDomain() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { CDPBridge, CDP_ERROR_CODES } from './src/devtools/CDPBridge.ts';
				export { registerServiceWorkerDomain } from './src/devtools/domains/serviceWorker.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

test('ServiceWorker domain emits deduplicated snapshots, caps fetch log, validates params, and disposes', async () => {
	const { CDPBridge, CDP_ERROR_CODES, registerServiceWorkerDomain } =
		await loadServiceWorkerDomain();
	const bridge = new CDPBridge();
	const events = [];
	bridge.onEvent((ev) => events.push(ev));

	const calls = [];
	let unsubscribed = 0;
	const sharedVer = {
		versionId: 'v1',
		registrationId: 'r1',
		scriptURL: 'https://example.test/sw.js',
		runningStatus: 'running',
		status: 'activated',
		controlledClients: ['c1'],
	};
	const reg = registerServiceWorkerDomain(
		bridge,
		{
			listRegistrations: () => [
				{
					registrationId: 'r1',
					scopeURL: 'https://example.test/',
					waiting: sharedVer,
					active: sharedVer,
				},
			],
			unregister: (s) => calls.push(['unregister', s]),
			skipWaiting: (s) => calls.push(['skipWaiting', s]),
			updateRegistration: (s) => calls.push(['updateRegistration', s]),
			deliverPushMessage: (o, r, d) => calls.push(['push', o, r, d]),
			subscribe: () => () => {
				unsubscribed++;
			},
		},
		{ maxFetchLogEntries: 2 },
	);

	await bridge.handleRawMessage(
		JSON.stringify({ id: 1, method: 'ServiceWorker.enable' }),
	);
	const regEv = events.find(
		(e) => e.method === 'ServiceWorker.workerRegistrationUpdated',
	);
	const verEv = events.find(
		(e) => e.method === 'ServiceWorker.workerVersionUpdated',
	);
	assert.equal(regEv.params.registrations.length, 1);
	// Deduplicated shared version across waiting and active slots.
	assert.equal(verEv.params.versions.length, 1);

	for (let i = 1; i <= 3; i++) {
		reg.notifyEvent({
			type: 'fetchIntercepted',
			entry: {
				registrationId: 'r1',
				versionId: 'v1',
				scopeURL: 'https://example.test/',
				requestId: `req-${i}`,
				url: `https://example.test/${i}`,
				method: 'GET',
				outcome: 'responded',
				status: 200,
				timestamp: i,
			},
		});
	}
	const logRes = await bridge.handleRawMessage(
		JSON.stringify({ id: 2, method: 'ServiceWorker.getFetchLog' }),
	);
	assert.deepEqual(
		logRes.result.entries.map((e) => e.requestId),
		['req-2', 'req-3'],
	);

	// Invalid params rejected with INVALID_PARAMS.
	for (const method of [
		'ServiceWorker.unregister',
		'ServiceWorker.skipWaiting',
		'ServiceWorker.updateRegistration',
		'ServiceWorker.deliverPushMessage',
	]) {
		const bad = await bridge.handleRawMessage(
			JSON.stringify({ id: 3, method, params: {} }),
		);
		assert.equal(bad.error.code, CDP_ERROR_CODES.INVALID_PARAMS, method);
	}

	await bridge.handleRawMessage(
		JSON.stringify({
			id: 4,
			method: 'ServiceWorker.deliverPushMessage',
			params: {
				origin: 'https://example.test',
				registrationId: 'r1',
				data: 'ping',
			},
		}),
	);
	assert.deepEqual(calls, [['push', 'https://example.test', 'r1', 'ping']]);

	reg.dispose();
	assert.equal(unsubscribed, 1);
	bridge.dispose();
});
