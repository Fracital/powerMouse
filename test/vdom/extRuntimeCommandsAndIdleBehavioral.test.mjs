import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { commandsApi, idleApi } from './src/extensions/runtime/api.ts';
				export { ChromeEvent } from './src/extensions/runtime/context.ts';
				export { useNatives } from './src/extensions/runtime/natives.ts';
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
mod.useNatives({
	Promise,
	Error,
	TypeError,
	JSON,
	setTimeout,
	Reflect,
});

function makeCtx(ext, workerImpl) {
	const events = new Map();
	return {
		ext,
		invalidated: false,
		event(name) {
			let ev = events.get(name);
			if (!ev) events.set(name, (ev = new mod.ChromeEvent(this, name)));
			return ev;
		},
		worker: workerImpl,
		method(run) {
			return (...args) => Promise.resolve().then(() => run(...args));
		},
		sync(run) {
			return run;
		},
	};
}

test('commandsApi.getAll uses worker result and falls back to manifest commands and shortcuts', async () => {
	const fromWorker = [
		{ name: 'toggle', description: 'Toggle', shortcut: 'Ctrl+Shift+T' },
	];
	const okCtx = makeCtx(
		{ manifest: { commands: {} }, shortcuts: {} },
		async () => fromWorker,
	);
	assert.deepEqual(await mod.commandsApi(okCtx).getAll(), fromWorker);

	const fallbackCtx = makeCtx(
		{
			manifest: {
				commands: {
					open: { description: 'Open panel' },
					unnamed: {},
				},
			},
			shortcuts: { open: 'Alt+O' },
		},
		async () => {
			throw new Error('offline');
		},
	);
	const api = mod.commandsApi(fallbackCtx);
	assert.deepEqual(await api.getAll(), [
		{ name: 'open', description: 'Open panel', shortcut: 'Alt+O' },
		{ name: 'unnamed', description: '', shortcut: '' },
	]);
	assert.equal(typeof api.onCommand.addListener, 'function');
});

test('idleApi exposes IdleState enum, active defaults, and onStateChanged event', async () => {
	const idle = mod.idleApi(makeCtx({ manifest: {} }, async () => null));
	assert.deepEqual(idle.IdleState, {
		ACTIVE: 'active',
		IDLE: 'idle',
		LOCKED: 'locked',
	});
	assert.equal(await idle.queryState(60), 'active');
	assert.equal(await idle.getAutoLockDelay(), 0);
	assert.doesNotThrow(() => idle.setDetectionInterval(30));
	assert.equal(typeof idle.onStateChanged.addListener, 'function');
});
