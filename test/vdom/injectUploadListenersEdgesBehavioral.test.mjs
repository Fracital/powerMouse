import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function bundleAndImport(entryAbs) {
	const result = await esbuild.build({
		stdin: {
			contents: `export * from ${JSON.stringify(entryAbs)};`,
			resolveDir: ROOT,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'browser',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('src/inject/uploadListeners.ts tracks upload listeners, capture, AbortSignal, hookRuns, and unload policy', async () => {
	const { trackUploadListeners } = await bundleAndImport(
		path.join(ROOT, 'src/inject/uploadListeners.ts'),
	);

	class FakeEventTarget {
		constructor() {
			this.calls = [];
			this.handlers = new Map();
		}
		addEventListener(type, listener, options) {
			this.calls.push(['add', type, listener, options]);
			this.handlers.set(type, listener);
			return 'added';
		}
		removeEventListener(type, listener, options) {
			this.calls.push(['remove', type, listener, options]);
			return 'removed';
		}
	}

	class FakeAbortSignal extends FakeEventTarget {
		constructor(aborted = false) {
			super();
			this._aborted = aborted;
		}
		get aborted() {
			return this._aborted;
		}
		fireAbort() {
			this._aborted = true;
			this.handlers.get('abort')?.();
		}
	}

	let reported = 0;
	let unloadAllowed = true;
	const fakeGlobal = {
		EventTarget: FakeEventTarget,
		AbortSignal: FakeAbortSignal,
		document: {
			permissionsPolicy: {
				allowsFeature: (feature) =>
					feature === 'unload' ? unloadAllowed : true,
			},
		},
	};
	const proxyModule = {
		wrapFunction(fn, handler) {
			return function (...args) {
				return handler(fn, this, args);
			};
		},
	};
	const client = { hookRuns: false };

	const tracker = trackUploadListeners(
		fakeGlobal,
		proxyModule,
		() => {
			reported++;
		},
		client,
	);

	const upload = new FakeEventTarget();
	const other = new FakeEventTarget();
	tracker.track(upload);

	assert.equal(tracker.listening(upload), false);
	assert.equal(tracker.listeningFor(upload, 'progress'), false);
	assert.equal(tracker.listening(other), false);

	// Function listener + null ignored
	const fn = () => {};
	upload.addEventListener('progress', null);
	assert.equal(tracker.listening(upload), false);
	upload.addEventListener('progress', fn, true);
	assert.equal(tracker.listening(upload), true);
	assert.equal(tracker.listeningFor(upload, 'progress'), true);
	assert.equal(tracker.listeningFor(upload, 'load'), false);

	// Removing with mismatched capture keeps it; matching object capture removes it
	upload.removeEventListener('progress', fn, false);
	assert.equal(tracker.listening(upload), true);
	upload.removeEventListener('progress', fn, { capture: true });
	assert.equal(tracker.listening(upload), false);

	// EventListenerObject support + AbortSignal already aborted
	const obj = { handleEvent() {} };
	const alreadyAborted = new FakeAbortSignal(true);
	upload.addEventListener('load', obj, { signal: alreadyAborted });
	assert.equal(tracker.listening(upload), false);

	// Live AbortSignal removes listener on abort
	const live = new FakeAbortSignal(false);
	upload.addEventListener('load', obj, { signal: live });
	assert.equal(tracker.listeningFor(upload, 'load'), true);
	live.fireAbort();
	assert.equal(tracker.listening(upload), false);

	// hookRuns bypasses counting
	client.hookRuns = true;
	upload.addEventListener('error', fn);
	assert.equal(tracker.listening(upload), false);
	client.hookRuns = false;

	// Untracked target unload listener calls reportProne when allowed, skips when disallowed
	assert.equal(other.addEventListener('unload', fn), 'added');
	assert.equal(reported, 1);
	unloadAllowed = false;
	const callsBefore = other.calls.length;
	assert.equal(other.addEventListener('unload', fn), undefined);
	assert.equal(other.calls.length, callsBefore);
	assert.equal(reported, 1);
});
