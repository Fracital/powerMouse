import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { useNatives } from './src/extensions/runtime/natives.ts';
				export { actionApi } from './src/extensions/runtime/api.ts';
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

function makeCtx({ iconRead, bitmapImpl }) {
	const state = { icons: null };
	const workerCalls = [];
	const closed = [];
	const blobs = [];
	mod.useNatives({
		URL: globalThis.URL,
		Blob: class FakeBlob {
			constructor(parts, opts) {
				this.bytes = parts[0];
				this.type = opts?.type;
				blobs.push(this);
			}
		},
		atob: globalThis.atob.bind(globalThis),
		createImageBitmap: async (blob) => {
			if (bitmapImpl) return bitmapImpl(blob);
			return {
				close() {
					closed.push(blob.type);
				},
			};
		},
		JSON: globalThis.JSON,
		Reflect: globalThis.Reflect,
		Error: globalThis.Error,
		TypeError: globalThis.TypeError,
		Promise: globalThis.Promise,
		setTimeout: globalThis.setTimeout.bind(globalThis),
		clearTimeout: globalThis.clearTimeout.bind(globalThis),
		console: globalThis.console,
	});
	return {
		state,
		workerCalls,
		closed,
		blobs,
		ext: { id: 'a'.repeat(32), name: 'PathIconExt' },
		method:
			(fn, { voidResult = false } = {}) =>
			async (...args) => {
				const value = await fn(...args);
				return voidResult ? undefined : value;
			},
		event: () => ({ api: {}, dispatch() {} }),
		worker: async (area, name, path) => {
			workerCalls.push({ area, name, path });
			return iconRead(path);
		},
		hub: async (name, _tabId, patch) => {
			if (name === 'action.set') Object.assign(state, patch);
			return undefined;
		},
	};
}

test('actionApi setIcon path decodes base64/percent data URLs, reads package icons, and keeps foreign URLs', async () => {
	const b64 = `data:image/png;base64,${Buffer.from('PNG').toString('base64')}`;
	const svg = 'data:image/svg+xml,%3Csvg%2F%3E';
	const ctx = makeCtx({
		iconRead: (path) => (path === '/images/icon.svg' ? svg : null),
	});
	const action = mod.actionApi(ctx, 'action');

	await action.setIcon({ path: b64 });
	assert.deepEqual(ctx.state.icons, { 16: b64, 32: b64 });
	assert.deepEqual(ctx.closed, ['image/png']);
	assert.equal(ctx.workerCalls.length, 0);

	await action.setIcon({
		path: { 16: 'images/icon.svg', 32: 'https://cdn.example/i.png' },
	});
	assert.deepEqual(ctx.state.icons, {
		16: svg,
		32: 'https://cdn.example/i.png',
	});
	assert.deepEqual(ctx.workerCalls, [
		{ area: 'icon', name: 'read', path: '/images/icon.svg' },
	]);
	assert.deepEqual(ctx.closed, ['image/png', 'image/svg+xml']);
});

test('actionApi setIcon path fails cleanly on missing file, malformed data URL, and decode error', async () => {
	const missingCtx = makeCtx({ iconRead: () => null });
	const missingAction = mod.actionApi(missingCtx, 'action');
	await assert.rejects(
		() => missingAction.setIcon({ path: 'images/missing.png' }),
		/Failed to set icon 'images\/missing\.png': Failed to fetch/,
	);

	await assert.rejects(
		() => missingAction.setIcon({ path: 'data:image/png;no-comma' }),
		/Failed to set icon 'data:image\/png;no-comma': Failed to fetch/,
	);

	const decodeCtx = makeCtx({
		iconRead: () => null,
		bitmapImpl: async () => {
			throw new Error('bad bitmap');
		},
	});
	const decodeAction = mod.actionApi(decodeCtx, 'action');
	await assert.rejects(
		() =>
			decodeAction.setIcon({
				path: `data:image/png;base64,${Buffer.from('X').toString('base64')}`,
			}),
		/bad bitmap/,
	);
});
