import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const built = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('clientRequests keeps requests for live clients and aborts gone clients', async () => {
	const origSelf = globalThis.self;
	let liveIds = ['c1'];
	globalThis.self = {
		clients: {
			matchAll: async () => liveIds.map((id) => ({ id })),
		},
	};
	try {
		const { holdRequest } = await loadModule('src/server/clientRequests.ts');
		let aborted1 = 0;
		const release1 = holdRequest('c1', () => {
			aborted1++;
		});
		// Let initial immediate sweep record c1 as seen and live.
		await new Promise((r) => setTimeout(r, 30));
		assert.equal(aborted1, 0);

		// Simulate c1 disappearing, and trigger an immediate sweep via a new client c2.
		liveIds = ['c2'];
		let aborted2 = 0;
		const release2 = holdRequest('c2', () => {
			aborted2++;
		});
		await new Promise((r) => setTimeout(r, 30));
		assert.equal(aborted1, 1);
		assert.equal(aborted2, 0);

		release1();
		release2();
	} finally {
		globalThis.self = origSelf;
	}
});

test('loadGrants accepts first channel for served client and rejects duplicate', async () => {
	const { servedLoadClient, openLoadChannel } = await loadModule(
		'src/server/loadGrants.ts',
	);
	servedLoadClient('client-a');

	const ch1 = new MessageChannel();
	const ch2 = new MessageChannel();
	try {
		assert.equal(openLoadChannel('client-a', ch1.port1), true);
		assert.equal(openLoadChannel('client-a', ch2.port1), false);
	} finally {
		ch1.port1.close();
		ch1.port2.close();
		ch2.port1.close();
		ch2.port2.close();
	}
});
