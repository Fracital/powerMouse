import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function bundleAndImport(entryFile) {
	const result = await esbuild.build({
		entryPoints: [path.resolve(root, entryFile)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl =
		'data:text/javascript;base64,' +
		Buffer.from(code).toString('base64') +
		`#${Math.random()}`;
	return import(dataUrl);
}

function makeFakeProxy() {
	return {
		wrapFunction(target, handler) {
			return function (...args) {
				return handler(target, this, args);
			};
		},
	};
}

function makeFakeGlobal(documentObj) {
	class FakeEventTarget {
		constructor() {
			this._listeners = new Map();
		}
		addEventListener(type, fn, opts) {
			if (!this._listeners.has(type)) this._listeners.set(type, []);
			this._listeners.get(type).push({ fn, opts });
		}
		removeEventListener(type, fn) {
			const list = this._listeners.get(type);
			if (!list) return;
			const idx = list.findIndex((item) => item.fn === fn);
			if (idx >= 0) list.splice(idx, 1);
		}
		dispatch(type, event) {
			for (const { fn } of [...(this._listeners.get(type) ?? [])]) {
				fn.call(this, event);
			}
		}
	}
	return {
		EventTarget: FakeEventTarget,
		AbortSignal,
		document: documentObj,
	};
}

test('uploadListeners: tracks add/remove, hookRuns, AbortSignal, and unload policy', async () => {
	const { trackUploadListeners } = await bundleAndImport(
		'src/inject/uploadListeners.ts',
	);
	let allowUnload = true;
	let reportCount = 0;
	const fakeGlobal = makeFakeGlobal({
		featurePolicy: {
			allowsFeature(name) {
				return name === 'unload' ? allowUnload : true;
			},
		},
	});
	const client = { hookRuns: false };
	const tracker = trackUploadListeners(
		fakeGlobal,
		makeFakeProxy(),
		() => {
			reportCount++;
		},
		client,
	);

	const upload = new fakeGlobal.EventTarget();
	tracker.track(upload);
	assert.equal(tracker.listening(upload), false);

	const fn = () => {};
	upload.addEventListener('progress', fn, { capture: true });
	assert.equal(tracker.listening(upload), true);
	assert.equal(tracker.listeningFor(upload, 'progress'), true);
	assert.equal(tracker.listeningFor(upload, 'load'), false);

	// Removal with wrong capture leaves it counted; matching capture removes it.
	upload.removeEventListener('progress', fn, false);
	assert.equal(tracker.listening(upload), true);
	upload.removeEventListener('progress', fn, { capture: true });
	assert.equal(tracker.listening(upload), false);

	// Listeners added during hookRuns are ignored.
	client.hookRuns = true;
	upload.addEventListener('load', fn);
	client.hookRuns = false;
	assert.equal(tracker.listening(upload), false);

	// Already-aborted signal is not counted.
	const aborted = new AbortController();
	aborted.abort();
	upload.addEventListener('load', fn, { signal: aborted.signal });
	assert.equal(tracker.listening(upload), false);

	// Unload policy triggers reportProne when allowed and skips native add when denied.
	const win = new fakeGlobal.EventTarget();
	win.addEventListener('unload', fn);
	assert.equal(reportCount, 1);
	assert.equal(win._listeners.get('unload')?.length, 1);

	allowUnload = false;
	win.addEventListener('unload', () => {});
	assert.equal(reportCount, 1);
	assert.equal(win._listeners.get('unload')?.length, 1);
});

test('violationViews: wraps function and handleEvent listeners for securitypolicyviolation only', async () => {
	const { trustTaggedViolations } = await bundleAndImport(
		'src/inject/violationViews.ts',
	);
	const fakeGlobal = makeFakeGlobal();
	const viewMap = new WeakMap();
	trustTaggedViolations(fakeGlobal, makeFakeProxy(), viewMap);

	const target = new fakeGlobal.EventTarget();
	const seen = [];
	const fnListener = (event) => seen.push(['fn', event]);
	const objListener = {
		handleEvent(event) {
			seen.push(['obj', event]);
		},
	};
	const otherListener = (event) => seen.push(['other', event]);

	target.addEventListener('securitypolicyviolation', fnListener);
	target.addEventListener('securitypolicyviolation', objListener);
	target.addEventListener('click', otherListener);

	const realEvent = { kind: 'real' };
	const taggedView = { kind: 'trusted-view' };
	viewMap.set(realEvent, taggedView);
	target.dispatch('securitypolicyviolation', realEvent);
	target.dispatch('click', realEvent);

	assert.deepEqual(seen, [
		['fn', taggedView],
		['obj', taggedView],
		['other', realEvent],
	]);

	// removeEventListener unwraps and removes cleanly.
	seen.length = 0;
	target.removeEventListener('securitypolicyviolation', fnListener);
	target.dispatch('securitypolicyviolation', { kind: 'untagged' });
	assert.deepEqual(seen, [['obj', { kind: 'untagged' }]]);
});
