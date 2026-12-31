import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadErrors() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { errorConsole } from './src/extensions/runtime/errors.ts';
				export { useNatives } from './src/extensions/runtime/natives.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

test('errorConsole toggles collect, omits SW console.warn wrap, prevents default when hidden, and falls back to event coords', async () => {
	const { errorConsole, useNatives } = await loadErrors();
	useNatives({
		JSON,
		Object,
		Reflect,
		defineProperty: Object.defineProperty,
		getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
		Error,
		Promise,
	});

	const workerCalls = [];
	const onMap = new Map();
	const winListeners = new Map();
	const origWarn = () => {};
	const fakeConsole = {
		error: () => {},
		warn: origWarn,
	};
	class FakeErrorEvent {
		constructor(init) {
			Object.assign(this, init);
			this.defaultPrevented = false;
		}
		preventDefault() {
			this.defaultPrevented = true;
		}
	}
	const fakeWin = {
		ErrorEvent: FakeErrorEvent,
		addEventListener: (type, fn) => winListeners.set(type, fn),
	};
	const ctx = {
		ext: { id: 'a'.repeat(32), collect: false },
		on: (type, fn) => onMap.set(type, fn),
		worker: async (...args) => workerCalls.push(args),
	};

	errorConsole(ctx, {
		win: fakeWin,
		console: fakeConsole,
		contextUrl: () => 'chrome-extension://a/sw.js',
		serviceWorker: true,
		hidden: () => true,
	});

	// Service worker leaves console.warn unwrapped and wraps console.error.
	assert.equal(fakeConsole.warn, origWarn);
	assert.notEqual(fakeConsole.error, undefined);

	// While collect is false, error event still calls preventDefault (hidden) but does not report.
	const ev1 = new FakeErrorEvent({
		message: 'suppressed',
		error: null,
		filename: 'chrome-extension://a/sw.js',
		lineno: 7,
		colno: 3,
	});
	winListeners.get('error')(ev1);
	assert.equal(ev1.defaultPrevented, true);
	assert.equal(workerCalls.length, 0);

	// Toggle collect on via bus message.
	onMap.get('collect')({ on: true });
	winListeners.get('error')(ev1);
	assert.equal(workerCalls.length, 1);
	assert.equal(workerCalls[0][2].isServiceWorker, true);
	assert.deepEqual(workerCalls[0][2].stackTrace, [
		{
			url: 'chrome-extension://a/sw.js',
			lineNumber: 7,
			columnNumber: 3,
			functionName: '',
		},
	]);

	// unhandledrejection reports with promise prefix and calls preventDefault.
	let rejPrevented = false;
	winListeners.get('unhandledrejection')({
		reason: new Error('rejected'),
		preventDefault: () => {
			rejPrevented = true;
		},
	});
	assert.equal(rejPrevented, true);
	assert.equal(
		workerCalls[1][2].message,
		'Uncaught (in promise) Error: rejected',
	);
});
