import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { useNatives } from './src/extensions/runtime/natives.ts';
				export { actionApi, declarativeContentApi } from './src/extensions/runtime/api.ts';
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
	setTimeout: globalThis.setTimeout.bind(globalThis),
	clearTimeout: globalThis.clearTimeout.bind(globalThis),
	console: globalThis.console,
});

function makeCtx() {
	const hubCalls = [];
	const state = { badgeColor: null };
	return {
		hubCalls,
		state,
		ext: { id: 'a'.repeat(32), name: 'ColorRuleExt' },
		method:
			(fn, { voidResult = false } = {}) =>
			async (...args) => {
				const value = await fn(...args);
				return voidResult ? undefined : value;
			},
		event: () => ({ api: {}, dispatch() {} }),
		listenerError() {},
		hub: async (name, ...args) => {
			hubCalls.push({ name, args });
			if (name === 'action.set') Object.assign(state, args[1]);
			if (name === 'action.get') return { ...state };
			return args[1];
		},
	};
}

test('declarativeContentApi addRules converts SetIcon imageData into icons and strips raw imageData', async () => {
	const savedDocument = globalThis.document;
	const savedImageData = globalThis.ImageData;
	globalThis.ImageData = class FakeImageData {
		constructor(data, width, height) {
			this.data = data;
			this.width = width;
			this.height = height;
		}
	};
	globalThis.document = {
		createElement() {
			const canvas = {
				width: 0,
				height: 0,
				getContext() {
					return { putImageData() {} };
				},
				toDataURL() {
					return `data:image/png;size=${canvas.width}`;
				},
			};
			return canvas;
		},
	};

	try {
		const ctx = makeCtx();
		const dc = mod.declarativeContentApi(ctx);
		const rules = [
			{
				id: 'icon-rule',
				conditions: [
					new dc.PageStateMatcher({ pageUrl: { hostSuffix: 'example.com' } }),
				],
				actions: [
					new dc.SetIcon({
						imageData: {
							16: { width: 16, height: 16, data: [0, 0, 0, 255] },
							32: { width: 32, height: 32, data: [1, 1, 1, 255] },
						},
					}),
					new dc.ShowAction(),
				],
			},
		];

		const echoed = await new Promise((resolve) => {
			dc.onPageChanged.addRules(rules, resolve);
		});
		assert.equal(echoed.length, 1);
		assert.equal('imageData' in echoed[0].actions[0], false);
		assert.deepEqual(echoed[0].actions[0].icons, {
			16: 'data:image/png;size=16',
			32: 'data:image/png;size=32',
		});
		assert.equal(
			echoed[0].actions[1].instanceType,
			'declarativeContent.ShowAction',
		);

		// Non-array rules argument becomes empty array
		const empty = await new Promise((resolve) => {
			dc.onPageChanged.addRules(null, resolve);
		});
		assert.deepEqual(empty, []);
	} finally {
		globalThis.document = savedDocument;
		globalThis.ImageData = savedImageData;
	}
});

test('actionApi color parsing accepts valid hex/rgb/named colors and rejects malformed specs', async () => {
	const ctx = makeCtx();
	const action = mod.actionApi(ctx, 'action');

	await action.setBadgeBackgroundColor({ color: '#abc' });
	assert.deepEqual(
		await action.getBadgeBackgroundColor({}),
		[170, 187, 204, 255],
	);

	await action.setBadgeBackgroundColor({ color: '  #112233  ' });
	assert.deepEqual(await action.getBadgeBackgroundColor({}), [17, 34, 51, 255]);

	await action.setBadgeBackgroundColor({ color: 'rgb(5, 6, 7)' });
	assert.deepEqual(await action.getBadgeBackgroundColor({}), [5, 6, 7, 255]);

	await action.setBadgeBackgroundColor({ color: 'transparent' });
	assert.deepEqual(await action.getBadgeBackgroundColor({}), [0, 0, 0, 0]);

	for (const bad of [
		'#12345',
		'#abc;',
		'rgb(',
		'rgb()',
		'rgba()',
		'purple',
		'#ggg',
	]) {
		await assert.rejects(
			() => action.setBadgeBackgroundColor({ color: bad }),
			/The color specification could not be parsed\./,
		);
	}
});
