import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					default as RevivingTransport,
					wispGone,
					connectionLost,
				} from './src/transport/RevivingTransport.ts';
				export {
					REQUEST_QUEUE,
					queueValue,
					SEEN_URGENCY,
					FIRST_IMAGES_URGENCY,
				} from './src/transport/requestQueue.ts';
			`,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

function makeFakeBase(label, handler) {
	return {
		ready: true,
		label,
		initCalls: 0,
		async init() {
			this.initCalls++;
		},
		request: handler,
		connect() {
			return [() => {}, () => {}];
		},
	};
}

test('RevivingTransport: wispGone classifies fatal tunnel errors', async () => {
	const { wispGone } = await loadModules();
	assert.equal(wispGone(new Error('MuxTaskEnded')), true);
	assert.equal(wispGone(new Error('WsImplSocketClosed')), true);
	assert.equal(wispGone('WebTransportCarrierLost'), true);
	assert.equal(wispGone(new Error('ECONNRESET')), false);
});

test('RevivingTransport: revives on dead connection and replays GET, not POST', async () => {
	const { RevivingTransport, connectionLost } = await loadModules();
	let built = 0;
	const transport = new RevivingTransport(() => {
		const id = ++built;
		return makeFakeBase(`t${id}`, async (_url, method) => {
			if (id === 1) throw new Error('MuxTaskEnded');
			return { status: 200, headers: [], body: `${method}:${id}` };
		});
	});

	assert.equal(transport.base.label, 't1');
	const getRes = await transport.request(
		new URL('https://app.example/'),
		'GET',
		null,
		[],
		undefined,
	);
	assert.equal(getRes.body, 'GET:2');
	assert.equal(transport.base.label, 't2');

	// connectionLost marks transport lost and triggers revive after having served
	let hookCalled = 0;
	const wrapped = {
		base: transport,
		onConnectionLost() {
			hookCalled++;
		},
	};
	connectionLost(wrapped);
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(hookCalled, 1);
	assert.equal(transport.base.label, 't3');

	// Non-replayable POST throws instead of replaying after MuxTaskEnded
	let postBuilt = 0;
	const postTransport = new RevivingTransport(() => {
		const id = ++postBuilt;
		return makeFakeBase(`p${id}`, async () => {
			throw new Error('MuxTaskEnded');
		});
	});
	await assert.rejects(
		() =>
			postTransport.request(
				new URL('https://app.example/submit'),
				'POST',
				'data',
				[],
				undefined,
			),
		/MuxTaskEnded/,
	);
});

test('requestQueue: formats queueValue with credential flag and image suffix', async () => {
	const { REQUEST_QUEUE, queueValue, SEEN_URGENCY, FIRST_IMAGES_URGENCY } =
		await loadModules();

	assert.equal(REQUEST_QUEUE, '$stomp$queue');
	assert.equal(
		queueValue(SEEN_URGENCY, true, 'req-1', 1234, true),
		'1 credentialed req-1 1234 image',
	);
	assert.equal(
		queueValue(FIRST_IMAGES_URGENCY, false, 'req-2', 5678, false),
		'2 anonymous req-2 5678',
	);
});
