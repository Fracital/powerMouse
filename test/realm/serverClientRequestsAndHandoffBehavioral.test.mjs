import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return await import(url);
}

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

test('holdRequest aborts vanished seen clients, skips released and never-seen clients', async () => {
	let liveClients = ['c1'];
	const prevSelf = globalThis.self;
	globalThis.self = {
		clients: {
			async matchAll() {
				return liveClients.map((id) => ({ id }));
			},
		},
	};
	try {
		const { holdRequest } = await loadModule('src/server/clientRequests.ts');

		let abortedVanished = 0;
		let abortedReleased = 0;
		let abortedNeverSeen = 0;

		holdRequest('c1', () => {
			abortedVanished++;
		});
		const release = holdRequest('c1', () => {
			abortedReleased++;
		});
		release();

		// Wait for initial sweep so c1 is recorded as seen alive.
		await tick(25);
		assert.equal(abortedVanished, 0);
		assert.equal(abortedReleased, 0);

		// Add a never-seen client and drop c1 from the live list; the new client
		// triggers an immediate sweep.
		liveClients = [];
		const releaseNever = holdRequest('c-never', () => {
			abortedNeverSeen++;
		});
		await tick(25);

		assert.equal(abortedVanished, 1);
		assert.equal(abortedReleased, 0);
		assert.equal(abortedNeverSeen, 0);

		releaseNever();
	} finally {
		globalThis.self = prevSelf;
	}
});

test('HandoffTransport settled waits for in-flight GET, replays on CONTROLLER_REPLACED, and does not retry POST', async () => {
	const { default: HandoffTransport, CONTROLLER_REPLACED } = await loadModule(
		'src/transport/HandoffTransport.ts',
	);

	// 1) settled() waits until the in-flight GET resolves.
	let finishGet;
	const remoteSettled = {
		ready: true,
		init: async () => {},
		close: () => {},
		requeue: () => {},
		request: () =>
			new Promise((resolve) => {
				finishGet = () =>
					resolve({
						body: null,
						headers: {},
						status: 200,
						statusText: 'OK',
					});
			}),
	};
	const htSettled = new HandoffTransport(remoteSettled, async () => undefined);
	let settledDone = false;
	const reqPromise = htSettled.request(
		new URL('https://example.com/'),
		'GET',
		null,
		{},
		undefined,
	);
	const settledPromise = htSettled.settled().then(() => {
		settledDone = true;
	});
	await tick(10);
	assert.equal(settledDone, false);
	finishGet();
	await Promise.all([reqPromise, settledPromise]);
	assert.equal(settledDone, true);

	// 2) GET failing with CONTROLLER_REPLACED replays on successor (calling init).
	let nextInitCalls = 0;
	let nextReqCalls = 0;
	const nextTransport = {
		ready: false,
		async init() {
			nextInitCalls++;
			this.ready = true;
		},
		async request(_url, method) {
			nextReqCalls++;
			assert.equal(method, 'GET');
			return {
				body: null,
				headers: {},
				status: 204,
				statusText: 'No Content',
			};
		},
	};
	const remoteReplaced = {
		ready: true,
		init: async () => {},
		close: () => {},
		requeue: () => {},
		request: async () => {
			throw new Error(CONTROLLER_REPLACED);
		},
	};
	let successorCalls = 0;
	const htReplay = new HandoffTransport(remoteReplaced, async () => {
		successorCalls++;
		return nextTransport;
	});
	const res = await htReplay.request(
		new URL('https://example.com/page'),
		'GET',
		null,
		{},
		undefined,
	);
	assert.equal(res.status, 204);
	assert.equal(successorCalls, 1);
	assert.equal(nextInitCalls, 1);
	assert.equal(nextReqCalls, 1);

	// 3) POST failing with CONTROLLER_REPLACED throws without calling successor().
	let postSuccessorCalls = 0;
	const htPost = new HandoffTransport(remoteReplaced, async () => {
		postSuccessorCalls++;
		return nextTransport;
	});
	await assert.rejects(
		() =>
			htPost.request(
				new URL('https://example.com/submit'),
				'POST',
				'payload',
				{},
				undefined,
			),
		{ message: CONTROLLER_REPLACED },
	);
	assert.equal(postSuccessorCalls, 0);
});
