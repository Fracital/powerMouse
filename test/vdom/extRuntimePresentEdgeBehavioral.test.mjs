import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadPresent() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					getterLike,
					methodLike,
					presentExtensionPage,
					setterLike,
					shown,
				} from './src/extensions/runtime/present.ts';
				export { masking, useNatives } from './src/extensions/runtime/natives.ts';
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

test('shown, getterLike, setterLike, and methodLike wrap and mask descriptors', async () => {
	const { getterLike, masking, methodLike, setterLike, shown, useNatives } =
		await loadPresent();
	const masked = [];
	masking.native = (_fn, name) => masked.push(name);
	useNatives({
		Reflect,
		defineProperty: Object.defineProperty,
		getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
		ownKeys: Reflect.ownKeys,
	});

	const id = 'a'.repeat(32);
	assert.equal(
		shown(`https://${id}.invalid/popup.html?x=1`),
		`chrome-extension://${id}/popup.html?x=1`,
	);
	assert.equal(
		shown(`blob:https://${id}.invalid/uuid-123`),
		`blob:chrome-extension://${id}/uuid-123`,
	);
	assert.equal(shown('https://example.test/'), 'https://example.test/');

	const target = { _v: 5 };
	Object.defineProperty(target, 'val', {
		get: getterLike('val', function () {
			return this._v;
		}),
		set: setterLike('val', function (v) {
			this._v = v;
		}),
	});
	assert.equal(target.val, 5);
	target.val = 9;
	assert.equal(target.val, 9);

	const m = methodLike({ name: 'add', length: 2 }, function (args) {
		return this._v + args[0] + args[1];
	});
	assert.equal(m.name, 'add');
	assert.equal(m.length, 2);
	assert.equal(m.call(target, 1, 2), 12);
	assert.deepEqual(masked, ['get val', 'set val', 'add']);
});

test('presentExtensionPage rewrites tagged location stand-in with chrome-extension parts', async () => {
	const { presentExtensionPage, useNatives } = await loadPresent();
	const id = 'b'.repeat(32);
	const emulated = `https://${id}.invalid/app/index.html?a=1#h`;

	const inner = {};
	Object.defineProperties(inner, {
		href: { get: () => emulated, enumerable: true, configurable: true },
		origin: {
			get: () => `https://${id}.invalid`,
			enumerable: true,
			configurable: true,
		},
		pathname: {
			get: () => '/app/index.html',
			enumerable: true,
			configurable: true,
		},
		search: { get: () => '?a=1', enumerable: true, configurable: true },
		hash: { get: () => '#h', enumerable: true, configurable: true },
		toString: {
			value: () => emulated,
			writable: true,
			enumerable: true,
			configurable: true,
		},
	});
	const realLoc = {};
	Object.defineProperty(realLoc, '__tag', {
		value: inner,
		writable: true,
		configurable: true,
		enumerable: false,
	});

	useNatives({
		Reflect,
		defineProperty: Object.defineProperty,
		getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
		ownKeys: Reflect.ownKeys,
		location: realLoc,
	});

	presentExtensionPage(`https://${id}.invalid/sw.js?v=2#top`);
	const standIn = realLoc.__tag;
	assert.notEqual(standIn, inner);
	assert.equal(standIn.origin, `chrome-extension://${id}`);
	assert.equal(standIn.pathname, '/sw.js');
	assert.equal(standIn.search, '?v=2');
	assert.equal(standIn.hash, '#top');
	assert.equal(standIn.toString(), `chrome-extension://${id}/sw.js?v=2#top`);
});
