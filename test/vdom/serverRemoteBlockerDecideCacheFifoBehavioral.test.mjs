import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { MessageChannel } from 'node:worker_threads';
import esbuild from 'esbuild';

async function loadRemoteBlocker() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { RemoteBlocker } from './src/server/remoteBlocker.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { RemoteBlocker } = await loadRemoteBlocker();

function makeRequest(id) {
	return {
		url: `https://cdn.test/asset-${id}.js`,
		source: 'https://example.test/',
		destination: 'script',
		method: 'GET',
		navigation: false,
		topLevel: false,
		ping: false,
		firstParty: false,
	};
}

describe('RemoteBlocker decide cache FIFO behavior', () => {
	test('caches hits (including null), does not reorder on hit, and evicts oldest entry past 512', async () => {
		const { port1, port2 } = new MessageChannel();
		const blocker = new RemoteBlocker();
		const calls = [];
		port2.on('message', (msg) => {
			if (msg.op === 'state') {
				port2.postMessage({
					blocker: msg.blocker,
					ready: true,
					result: { sdkShims: false },
				});
				return;
			}
			if (msg.op === 'settled') {
				port2.postMessage({
					blocker: msg.blocker,
					ready: true,
					result: true,
				});
				return;
			}
			const url = msg.args[0].url;
			calls.push(url);
			port2.postMessage({
				blocker: msg.blocker,
				ready: true,
				result: url.endsWith('-0.js') ? null : { block: false },
			});
		});

		try {
			blocker.bind(port1);
			assert.equal(await blocker.settled(false, 500), true);
			assert.equal(blocker.ready, true);
			// Populate 0..511 (entry 0 caches null)
			for (let i = 0; i < 512; i++) {
				const res = await blocker.decide(makeRequest(i));
				if (i === 0) assert.equal(res, null);
			}
			assert.equal(calls.length, 512);

			// Hit entry 0: served from cache, and stays oldest under FIFO (no LRU bump)
			assert.equal(await blocker.decide(makeRequest(0)), null);
			assert.equal(calls.length, 512);

			// Inserting 512 evicts entry 0 (oldest), while entry 1 stays cached
			await blocker.decide(makeRequest(512));
			assert.equal(calls.length, 513);

			await blocker.decide(makeRequest(1));
			assert.equal(calls.length, 513);

			await blocker.decide(makeRequest(0));
			assert.equal(calls.length, 514);
		} finally {
			port1.close();
			port2.close();
		}
	});
});
