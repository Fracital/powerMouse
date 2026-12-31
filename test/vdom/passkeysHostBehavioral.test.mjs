import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const REPO_ROOT = process.cwd();

async function loadHost() {
	const result = await esbuild.build({
		entryPoints: [path.join(REPO_ROOT, 'src/passkeys/host.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

async function loadTypes() {
	const result = await esbuild.build({
		entryPoints: [path.join(REPO_ROOT, 'src/passkeys/types.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

function makeFakePort() {
	const listeners = new Map();
	const port = {
		started: false,
		closed: false,
		addEventListener(type, fn) {
			if (!listeners.has(type)) listeners.set(type, []);
			listeners.get(type).push(fn);
		},
		start() {
			port.started = true;
		},
		close() {
			port.closed = true;
		},
		emit(type, event = {}) {
			for (const fn of listeners.get(type) ?? []) {
				fn(event);
			}
		},
	};
	return port;
}

const basePrompt = {
	type: 'get',
	rpId: 'example.com',
	origin: 'https://example.com',
	userVerification: 'preferred',
};

test('askHost merges prompt and extra, filters answer fields, and manages port lifecycle', async () => {
	const { askHost } = await loadHost();
	const port = makeFakePort();
	let seenRequest = null;

	const answer = await askHost(
		{
			onRequest(req) {
				assert.equal(port.started, true);
				assert.equal(port.closed, false);
				seenRequest = req;
				return {
					credential: 'cred-abc',
					userVerified: true,
					ignored: 123,
				};
			},
		},
		basePrompt,
		port,
		{ frame: 'frame-1' },
	);

	assert.equal(seenRequest.rpId, 'example.com');
	assert.equal(seenRequest.origin, 'https://example.com');
	assert.equal(seenRequest.frame, 'frame-1');
	assert.equal(seenRequest.signal.aborted, false);
	assert.deepEqual(answer, { credential: 'cred-abc', userVerified: true });
	assert.equal(port.closed, true);

	// Non-string credential and truthy non-boolean userVerified are dropped.
	const port2 = makeFakePort();
	const filtered = await askHost(
		{
			onRequest() {
				return { credential: 42, userVerified: 'true' };
			},
		},
		basePrompt,
		port2,
		{},
	);
	assert.deepEqual(filtered, {});
	assert.equal(port2.closed, true);

	// Null, undefined, and primitive returns resolve to null.
	for (const bad of [null, undefined, 'yes', 7, false]) {
		const p = makeFakePort();
		const res = await askHost({ onRequest: () => bad }, basePrompt, p, {});
		assert.equal(res, null);
		assert.equal(p.closed, true);
	}
});

test('askHost returns null on sync throw and async rejection and always closes port', async () => {
	const { askHost } = await loadHost();

	const port1 = makeFakePort();
	const syncRes = await askHost(
		{
			onRequest() {
				throw new Error('boom');
			},
		},
		basePrompt,
		port1,
		{},
	);
	assert.equal(syncRes, null);
	assert.equal(port1.closed, true);

	const port2 = makeFakePort();
	const asyncRes = await askHost(
		{
			async onRequest() {
				throw new Error('async boom');
			},
		},
		basePrompt,
		port2,
		{},
	);
	assert.equal(asyncRes, null);
	assert.equal(port2.closed, true);
});

test('askHost aborts signal and returns null on PASSKEY_CANCEL or port close, ignoring other messages', async () => {
	const { askHost } = await loadHost();
	const { PASSKEY_CANCEL } = await loadTypes();

	// Unrelated message does not abort.
	const okPort = makeFakePort();
	let okSignal = null;
	const okPromise = askHost(
		{
			onRequest(req) {
				okSignal = req.signal;
				return new Promise((resolve) => {
					setTimeout(() => resolve({ credential: 'kept' }), 10);
				});
			},
		},
		basePrompt,
		okPort,
		{},
	);
	okPort.emit('message', { data: 'noop' });
	assert.equal(okSignal.aborted, false);
	assert.deepEqual(await okPromise, { credential: 'kept' });
	assert.equal(okPort.closed, true);

	// PASSKEY_CANCEL aborts and causes null return even if onRequest resolves.
	const cancelPort = makeFakePort();
	let resolveCancel;
	let cancelSignal = null;
	const cancelPromise = askHost(
		{
			onRequest(req) {
				cancelSignal = req.signal;
				return new Promise((resolve) => {
					resolveCancel = resolve;
				});
			},
		},
		basePrompt,
		cancelPort,
		{},
	);
	cancelPort.emit('message', { data: PASSKEY_CANCEL });
	assert.equal(cancelSignal.aborted, true);
	resolveCancel({ credential: 'too-late', userVerified: true });
	assert.equal(await cancelPromise, null);
	assert.equal(cancelPort.closed, true);

	// Port close event aborts and returns null.
	const closePort = makeFakePort();
	let resolveClose;
	let closeSignal = null;
	const closePromise = askHost(
		{
			onRequest(req) {
				closeSignal = req.signal;
				return new Promise((resolve) => {
					resolveClose = resolve;
				});
			},
		},
		basePrompt,
		closePort,
		{},
	);
	closePort.emit('close');
	assert.equal(closeSignal.aborted, true);
	resolveClose({ credential: 'after-close' });
	assert.equal(await closePromise, null);
	assert.equal(closePort.closed, true);
});
