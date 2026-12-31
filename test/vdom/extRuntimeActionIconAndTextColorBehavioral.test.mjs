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
mod.useNatives({
	JSON: globalThis.JSON,
	Reflect: globalThis.Reflect,
	Error: globalThis.Error,
	TypeError: globalThis.TypeError,
	Promise: globalThis.Promise,
	defineProperty: Object.defineProperty,
	getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
	setPrototypeOf: Object.setPrototypeOf,
	structuredClone: globalThis.structuredClone.bind(globalThis),
	setTimeout: globalThis.setTimeout.bind(globalThis),
	clearTimeout: globalThis.clearTimeout.bind(globalThis),
	randomUUID: () => '00000000-0000-4000-8000-000000000001',
	callback: (fn) => fn,
	console: globalThis.console,
});

function makeCtx() {
	const state = { badgeTextColor: null, icons: null };
	const calls = [];
	return {
		state,
		calls,
		ext: {
			id: 'a'.repeat(32),
			name: 'IconExt',
			manifest: { manifest_version: 3 },
		},
		method:
			(fn, { voidResult = false } = {}) =>
			async (...args) => {
				const value = await fn(...args);
				return voidResult ? undefined : value;
			},
		event: () => ({ api: {}, dispatch() {} }),
		hub: async (name, tabId, patch) => {
			calls.push({ name, tabId, patch });
			if (name === 'action.set') Object.assign(state, patch);
			if (name === 'action.get') return { ...state };
			return undefined;
		},
	};
}

test('actionApi setIcon converts single and size-keyed imageData via pickSizes', async () => {
	const savedDocument = globalThis.document;
	const savedImageData = globalThis.ImageData;
	const drawn = [];
	globalThis.ImageData = class FakeImageData {
		constructor(data, width, height) {
			this.data = data;
			this.width = width;
			this.height = height;
		}
	};
	globalThis.document = {
		createElement(tag) {
			assert.equal(tag, 'canvas');
			const canvas = {
				width: 0,
				height: 0,
				getContext() {
					return {
						putImageData(img) {
							drawn.push({ w: img.width, h: img.height, first: img.data[0] });
						},
					};
				},
				toDataURL(mime) {
					assert.equal(mime, 'image/png');
					return `data:image/png;w=${canvas.width}`;
				},
			};
			return canvas;
		},
	};

	try {
		const ctx = makeCtx();
		const action = mod.actionApi(ctx, 'action');

		await action.setIcon({
			tabId: 5,
			imageData: { width: 24, height: 24, data: [7, 0, 0, 255] },
		});
		assert.deepEqual(ctx.state.icons, {
			16: 'data:image/png;w=24',
			32: 'data:image/png;w=24',
		});

		// picks nearest bigger size (16 -> 20, 32 -> 48) and ignores non-positive/NaN keys
		await action.setIcon({
			imageData: {
				0: { width: 1, height: 1, data: [1, 0, 0, 255] },
				bad: { width: 2, height: 2, data: [2, 0, 0, 255] },
				20: { width: 20, height: 20, data: [20, 0, 0, 255] },
				48: { width: 48, height: 48, data: [48, 0, 0, 255] },
			},
		});
		assert.deepEqual(ctx.state.icons, {
			16: 'data:image/png;w=20',
			32: 'data:image/png;w=48',
		});

		// falls back to nearest smaller when no size >= 32
		await action.setIcon({
			imageData: {
				12: { width: 12, height: 12, data: [12, 0, 0, 255] },
			},
		});
		assert.deepEqual(ctx.state.icons, {
			16: 'data:image/png;w=12',
			32: 'data:image/png;w=12',
		});

		assert.equal(drawn.length, 6);
		await assert.rejects(
			() => action.setIcon({}),
			/Either path or imageData must be specified\./,
		);
	} finally {
		globalThis.document = savedDocument;
		globalThis.ImageData = savedImageData;
	}
});

test('actionApi setBadgeTextColor and getBadgeTextColor parse hex, rgba, and null', async () => {
	const ctx = makeCtx();
	const action = mod.actionApi(ctx, 'action');

	assert.deepEqual(await action.getBadgeTextColor({}), [0, 0, 0, 0]);

	await action.setBadgeTextColor({ color: '#0f08' });
	assert.deepEqual(await action.getBadgeTextColor({}), [0, 255, 0, 136]);

	await action.setBadgeTextColor({ color: '#11223344' });
	assert.deepEqual(await action.getBadgeTextColor({}), [17, 34, 51, 68]);

	await action.setBadgeTextColor({ color: 'rgba(10, 20, 30, 0.5)' });
	assert.deepEqual(await action.getBadgeTextColor({}), [10, 20, 30, 128]);
});
