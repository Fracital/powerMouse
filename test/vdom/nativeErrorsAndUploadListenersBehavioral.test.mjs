import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tmpDir;
let errMod;
let upMod;

before(async () => {
	tmpDir = mkdtempSync(join(tmpdir(), 'stomp-e1227-'));
	const errOut = join(tmpDir, 'nativeErrors.mjs');
	const upOut = join(tmpDir, 'uploadListeners.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: ['src/inject/nativeErrors.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'node20',
			outfile: errOut,
		}),
		esbuild.build({
			entryPoints: ['src/inject/uploadListeners.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'node20',
			outfile: upOut,
		}),
	]);
	errMod = await import(pathToFileURL(errOut).href);
	upMod = await import(pathToFileURL(upOut).href);
});

after(() => {
	if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

it('nativeErrors attaches stacks, tracks skippedFrames, and evaluates failsToParse', () => {
	const err = new DOMException('blocked', 'SecurityError');
	const wrapped = errMod.withStack(err, 2);
	assert.equal(wrapped, err);
	assert.equal(typeof wrapped.stack, 'string');
	assert.ok(wrapped.stack.length > 0);
	assert.equal(errMod.skippedFrames.get(err), 2);

	const client = {
		isDOM: true,
		baseHref: 'https://example.test/app/',
		baseURI: { href: 'https://example.test/app/' },
	};
	assert.equal(errMod.failsToParse(client, '/relative/path'), false);
	assert.equal(errMod.failsToParse(client, 'https://other.test/'), false);
	assert.equal(errMod.failsToParse(client, 'http://[::1'), true);
});

it('uploadListeners tracks add/remove, clears on AbortSignal abort, and ignores already-aborted signals', () => {
	class FakeEventTarget extends EventTarget {}
	const fakeGlobal = {
		EventTarget: FakeEventTarget,
		AbortSignal,
	};
	const proxyModule = {
		wrapFunction: (fn, handler) =>
			function (...args) {
				return handler(fn, this, args);
			},
	};
	const tracker = upMod.trackUploadListeners(fakeGlobal, proxyModule);
	const upload = new FakeEventTarget();
	tracker.track(upload);
	assert.equal(tracker.listening(upload), false);

	const fn = () => {};
	upload.addEventListener('progress', fn);
	assert.equal(tracker.listening(upload), true);
	assert.equal(tracker.listeningFor(upload, 'progress'), true);
	assert.equal(tracker.listeningFor(upload, 'load'), false);
	upload.removeEventListener('progress', fn);
	assert.equal(tracker.listening(upload), false);

	// AbortSignal clears listener when aborted.
	const ac = new AbortController();
	upload.addEventListener('load', fn, { signal: ac.signal });
	assert.equal(tracker.listeningFor(upload, 'load'), true);
	ac.abort();
	assert.equal(tracker.listeningFor(upload, 'load'), false);

	// Already-aborted signal is ignored.
	const preAborted = new AbortController();
	preAborted.abort();
	upload.addEventListener('error', fn, { signal: preAborted.signal });
	assert.equal(tracker.listeningFor(upload, 'error'), false);
});
