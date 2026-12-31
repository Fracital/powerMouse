import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { errorConsole } from './src/extensions/runtime/errors.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const mod = await loadBundle();

test('errorConsole toggles collecting via collect event and reports serviceWorker uncaught errors', () => {
	const listeners = new Map();
	const reports = [];
	const ctx = {
		ext: { collect: false },
		on: (event, fn) => listeners.set(event, fn),
		worker: async (_ns, _call, payload) => {
			reports.push(payload);
		},
	};

	const ec = mod.errorConsole(ctx, {
		win: null,
		console: null,
		contextUrl: () => 'chrome-extension://aaa/sw.js',
		serviceWorker: true,
	});

	ec.uncaught(new Error('ignored while off'));
	assert.equal(reports.length, 0);

	listeners.get('collect')({ on: true });
	ec.uncaught(new Error('boom'));
	assert.equal(reports.length, 1);
	assert.ok(reports[0].message.includes('Uncaught'));
	assert.ok(reports[0].message.includes('boom'));
	assert.equal(reports[0].isServiceWorker, true);
	assert.equal(reports[0].contextUrl, 'chrome-extension://aaa/sw.js');

	listeners.get('collect')({ on: false });
	ec.listener(new Error('stopped again'));
	assert.equal(reports.length, 1);
});

test('errorConsole prevents default on hidden ErrorEvent even while not collecting', () => {
	const winListeners = new Map();
	class FakeErrorEvent {
		constructor(init) {
			Object.assign(this, init);
			this.prevented = false;
		}
		preventDefault() {
			this.prevented = true;
		}
	}
	const win = {
		ErrorEvent: FakeErrorEvent,
		addEventListener: (type, fn) => winListeners.set(type, fn),
	};
	const reports = [];
	const ctx = {
		ext: { collect: false },
		on: () => {},
		worker: async (_ns, _call, payload) => {
			reports.push(payload);
		},
	};

	mod.errorConsole(ctx, {
		win,
		console: null,
		contextUrl: () => 'chrome-extension://aaa/bg.html',
		hidden: () => true,
	});

	const evt = new FakeErrorEvent({ message: 'hidden boom', error: null });
	winListeners.get('error')(evt);
	assert.equal(evt.prevented, true);
	assert.equal(reports.length, 0);
});
