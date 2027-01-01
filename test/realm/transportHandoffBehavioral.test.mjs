import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadHandoff() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/transport/HandoffTransport.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('HandoffTransport replays bodyless GET/HEAD/OPTIONS on handoff errors and rejects POST/body/unrelated/aborted', async () => {
	const {
		default: HandoffTransport,
		CONTROLLER_REPLACED,
		CONTROLLER_RETIRED,
	} = await loadHandoff();

	const url = new URL('https://example.test/data');
	const okRes = { status: 200, headers: [], body: null };

	// Replay on CONTROLLER_REPLACED and init successor when not ready
	let inited = 0;
	let successorCalls = 0;
	const requeued = [];
	const successor = {
		ready: false,
		async init() {
			inited++;
			this.ready = true;
		},
		async request() {
			successorCalls++;
			return okRes;
		},
		requeue(id, op) {
			requeued.push(['next', id, op]);
		},
	};
	const remote = {
		ready: true,
		async init() {},
		close() {},
		requeue(id, op) {
			requeued.push(['remote', id, op]);
		},
		async request() {
			throw new Error(CONTROLLER_REPLACED);
		},
	};

	const ht = new HandoffTransport(remote, async () => successor);
	assert.equal(await ht.request(url, 'get', null, [], undefined), okRes);
	assert.equal(inited, 1);
	assert.equal(successorCalls, 1);

	ht.requeue('r1', 'raise');
	assert.deepEqual(requeued, [
		['remote', 'r1', 'raise'],
		['next', 'r1', 'raise'],
	]);

	// Replay HEAD and OPTIONS on CONTROLLER_RETIRED
	const remoteRetired = {
		...remote,
		async request() {
			throw new Error(CONTROLLER_RETIRED);
		},
	};
	const ht2 = new HandoffTransport(remoteRetired, async () => successor);
	assert.equal(await ht2.request(url, 'HEAD', null, [], undefined), okRes);
	assert.equal(await ht2.request(url, 'OPTIONS', null, [], undefined), okRes);
	assert.equal(successorCalls, 3);

	// POST and bodyful GET do NOT replay
	await assert.rejects(
		() => ht.request(url, 'POST', null, [], undefined),
		new RegExp(CONTROLLER_REPLACED),
	);
	await assert.rejects(
		() => ht.request(url, 'GET', 'payload', [], undefined),
		new RegExp(CONTROLLER_REPLACED),
	);
	assert.equal(successorCalls, 3);

	// Unrelated error does NOT replay
	const htOther = new HandoffTransport(
		{
			...remote,
			async request() {
				throw new Error('Network down');
			},
		},
		async () => successor,
	);
	await assert.rejects(
		() => htOther.request(url, 'GET', null, [], undefined),
		/Network down/,
	);
	assert.equal(successorCalls, 3);

	// Aborted signal does NOT replay
	const ctrl = new AbortController();
	ctrl.abort();
	await assert.rejects(
		() => ht.request(url, 'GET', null, [], ctrl.signal),
		new RegExp(CONTROLLER_REPLACED),
	);
	assert.equal(successorCalls, 3);
});

test('HandoffTransport settled() waits for in-flight requests', async () => {
	const { default: HandoffTransport } = await loadHandoff();

	let finish;
	const remote = {
		ready: true,
		async init() {},
		close() {},
		requeue() {},
		request() {
			return new Promise((resolve) => {
				finish = () => resolve({ status: 204, headers: [], body: null });
			});
		},
	};

	const ht = new HandoffTransport(remote, async () => undefined);
	await ht.settled();

	let settledDone = false;
	const reqPromise = ht.request(
		new URL('https://example.test/slow'),
		'GET',
		null,
		[],
		undefined,
	);
	const settlePromise = ht.settled().then(() => {
		settledDone = true;
	});
	await Promise.resolve();
	assert.equal(settledDone, false);

	finish();
	await Promise.all([reqPromise, settlePromise]);
	assert.equal(settledDone, true);
});
