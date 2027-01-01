import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadHandoff() {
	const result = await esbuild.build({
		entryPoints: ['src/transport/HandoffTransport.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const {
	default: HandoffTransport,
	CONTROLLER_REPLACED,
	CONTROLLER_RETIRED,
} = await loadHandoff();

describe('transport/HandoffTransport retry and settled semantics', () => {
	test('replays bodyless GET/HEAD/OPTIONS on CONTROLLER_REPLACED/RETIRED and initializes successor', async () => {
		let successorInits = 0;
		let successorCalls = 0;
		const requeues = [];
		const successor = {
			ready: false,
			init: async () => {
				successorInits += 1;
				successor.ready = true;
			},
			requeue: (id, op) => requeues.push(['succ', id, op]),
			request: async () => {
				successorCalls += 1;
				return { body: null, headers: {}, status: 200, statusText: 'OK' };
			},
		};
		const remote = {
			ready: true,
			init: async () => {},
			close: () => {},
			requeue: (id, op) => requeues.push(['rem', id, op]),
			request: async (_url, method) => {
				throw new Error(
					method === 'get' ? CONTROLLER_RETIRED : CONTROLLER_REPLACED,
				);
			},
		};

		const ht = new HandoffTransport(remote, async () => successor);
		const url = new URL('https://example.test/data');
		const r1 = await ht.request(url, 'get', null, {}, undefined);
		const r2 = await ht.request(url, 'HEAD', null, {}, undefined);
		const r3 = await ht.request(url, 'OPTIONS', null, {}, undefined);
		assert.equal(r1.status, 200);
		assert.equal(r2.status, 200);
		assert.equal(r3.status, 200);
		assert.equal(successorInits, 1);
		assert.equal(successorCalls, 3);

		ht.requeue('req-1', 'raise');
		assert.deepEqual(requeues, [
			['rem', 'req-1', 'raise'],
			['succ', 'req-1', 'raise'],
		]);
	});

	test('does not replay POST, bodyful GET, aborted requests, or non-handoff errors', async () => {
		let successorCalls = 0;
		const ht = new HandoffTransport(
			{
				ready: true,
				init: async () => {},
				close: () => {},
				requeue: () => {},
				request: async (_url, method) => {
					if (method === 'DELETE') throw new Error('network boom');
					throw new Error(CONTROLLER_REPLACED);
				},
			},
			async () => {
				successorCalls += 1;
				return undefined;
			},
		);

		const url = new URL('https://example.test/data');
		await assert.rejects(
			() => ht.request(url, 'POST', null, {}, undefined),
			/Controller replaced/,
		);
		await assert.rejects(
			() => ht.request(url, 'GET', 'payload', {}, undefined),
			/Controller replaced/,
		);
		await assert.rejects(
			() => ht.request(url, 'DELETE', null, {}, undefined),
			/network boom/,
		);
		const ac = new AbortController();
		ac.abort();
		await assert.rejects(
			() => ht.request(url, 'GET', null, {}, ac.signal),
			/Controller replaced/,
		);
		assert.equal(successorCalls, 0);
	});
});
