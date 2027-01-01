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
					markHostInput,
					watchHostInput,
				} from './src/controller/hostActivation.ts';
				export { hostReload } from './src/controller/hostReload.ts';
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

test('markHostInput: walks child frames and calls markActivation only on matching client', async () => {
	const { markHostInput } = await loadModules();
	const calls = [];
	const prevWindow = globalThis.window;
	const hostWin = { length: 0 };
	globalThis.window = hostWin;
	try {
		const grandchild = { length: 0 };
		grandchild.__client = {
			global: grandchild,
			markActivation: (c, isHost, now) =>
				calls.push(['grand', c === grandchild.__client, isHost, now]),
		};

		const child1 = { length: 1, 0: grandchild };
		child1.__client = {
			global: child1,
			markActivation: (c, isHost, now) =>
				calls.push(['child1', c === child1.__client, isHost, now]),
		};

		// Mismatched global must be skipped
		const child2 = { length: 0 };
		child2.__client = {
			global: {},
			markActivation: () => calls.push(['wrong']),
		};

		const root = { length: 3, 0: child1, 1: child2, 2: hostWin };
		markHostInput(root, '__client', 12345);

		assert.deepEqual(calls, [
			['child1', true, true, 12345],
			['grand', true, true, 12345],
		]);
	} finally {
		if (prevWindow === undefined) delete globalThis.window;
		else globalThis.window = prevWindow;
	}
});

test('watchHostInput: filters untrusted events and modifier keys', async () => {
	const { watchHostInput } = await loadModules();
	const listeners = new Map();
	const prevWindow = globalThis.window;
	globalThis.window = {
		length: 0,
		addEventListener: (type, fn) => listeners.set(type, fn),
	};
	const notified = [];
	try {
		watchHostInput('__client', (now) => notified.push(now));
		const keydown = listeners.get('keydown');
		const pointerdown = listeners.get('pointerdown');
		assert.equal(typeof keydown, 'function');
		assert.equal(typeof pointerdown, 'function');

		// Untrusted and modifier keys are ignored
		keydown({ isTrusted: false, type: 'keydown', key: 'a' });
		keydown({ isTrusted: true, type: 'keydown', key: 'Shift' });
		keydown({ isTrusted: true, type: 'keydown', key: 'Escape' });
		pointerdown({ isTrusted: true, type: 'pointerdown', pointerType: 'touch' });
		assert.equal(notified.length, 0);

		// Trusted non-modifier key notifies callback once
		keydown({ isTrusted: true, type: 'keydown', key: 'a' });
		assert.equal(notified.length, 1);
		assert.equal(typeof notified[0], 'number');
	} finally {
		if (prevWindow === undefined) delete globalThis.window;
		else globalThis.window = prevWindow;
	}
});

test('hostReload: resolves undefined without document/navigation entry', async () => {
	const { hostReload } = await loadModules();
	assert.equal(await hostReload(), undefined);
});
