import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function load(entry) {
	const out = await esbuild.build({
		entryPoints: [path.join(root, entry)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('ClientFrames attributes, resolves owner fallback, tracks silence, and prunes disconnected/gone clients', async () => {
	const { ClientFrames } = await load('src/controller/clientFrames.ts');
	const f1 = { element: { isConnected: true } };
	const f2 = { element: { isConnected: true } };
	let frames = [f1, f2];
	const asked = [];
	const cf = new ClientFrames(
		() => frames,
		async (clients) => {
			asked.push(clients);
			return clients.filter((c) => c === 'gone-me');
		},
	);

	cf.attribute('doc-1', f1);
	assert.equal(cf.frame('doc-1'), f1);
	assert.equal(cf.frame('worker-1', 'doc-1'), f1);
	assert.equal(cf.frame('missing'), null);

	cf.silence('sw-1');
	assert.equal(cf.silent('sw-1'), true);
	cf.attribute('sw-1', f2);
	assert.equal(cf.silent('sw-1'), false);
	assert.equal(cf.frame('sw-1'), f2);

	f1.element.isConnected = false;
	assert.equal(cf.frame('doc-1'), null);
	frames = [f2];

	cf.attribute('gone-me', f2);
	for (let i = 0; i < 16; i++) cf.attribute(`c-${i}`, f2);
	await new Promise((r) => setTimeout(r, 10));
	assert.ok(asked.length >= 1);
	assert.equal(cf.frame('gone-me'), null);
});

test('boundedBody passes through h2/h3 and small content-length, and drains/cancels unbounded http/1.1 bodies', async () => {
	const { boundedBody, HOLD_MAX } = await load('src/transport/boundedBody.ts');
	const makeStream = (chunks) =>
		new ReadableStream({
			start(controller) {
				for (const c of chunks) controller.enqueue(c);
				controller.close();
			},
		});

	const h2Body = makeStream([new Uint8Array([1])]);
	assert.equal(
		boundedBody({ body: h2Body, headers: [], httpVersion: 'h2' }, h2Body),
		h2Body,
	);

	const smallBody = makeStream([new Uint8Array([1, 2])]);
	assert.equal(
		boundedBody(
			{
				body: smallBody,
				headers: [['Content-Length', String(HOLD_MAX)]],
				httpVersion: 'http/1.1',
			},
			smallBody,
		),
		smallBody,
	);

	const wrappedSrc = makeStream([new Uint8Array([1, 2]), new Uint8Array([3])]);
	const wrapped = boundedBody(
		{ body: wrappedSrc, headers: [], httpVersion: 'http/1.1' },
		wrappedSrc,
	);
	assert.notEqual(wrapped, wrappedSrc);
	const out = [];
	for await (const chunk of wrapped) out.push(...chunk);
	assert.deepEqual(out, [1, 2, 3]);
});

test('requestQueue formats credentialed, anonymous, and image urgency values', async () => {
	const { REQUEST_QUEUE, queueValue, SEEN_URGENCY, FIRST_IMAGES_URGENCY } =
		await load('src/transport/requestQueue.ts');
	assert.equal(REQUEST_QUEUE, '$stomp$queue');
	assert.equal(SEEN_URGENCY, 1);
	assert.equal(FIRST_IMAGES_URGENCY, 2);
	assert.equal(
		queueValue(3, true, 'r1', 1000, false),
		'3 credentialed r1 1000',
	);
	assert.equal(
		queueValue(1, false, 'r2', 2000, true),
		'1 anonymous r2 2000 image',
	);
});
