import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { useNatives, masking } from './src/extensions/runtime/natives.ts';
				export {
					shown,
					getterLike,
					setterLike,
					methodLike,
				} from './src/extensions/runtime/present.ts';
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
const masked = [];
mod.useNatives({
	Reflect: globalThis.Reflect,
	defineProperty: Object.defineProperty,
	getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
});
mod.masking.native = (fn, name) => {
	masked.push([fn, name]);
};

const ID = 'abcdefghijklmnopabcdefghijklmnop';

test('shown rewrites emulated and blob emulated extension URLs and leaves others untouched', () => {
	assert.equal(
		mod.shown(`https://${ID}.invalid/popup.html?x=1`),
		`chrome-extension://${ID}/popup.html?x=1`,
	);
	assert.equal(
		mod.shown(`blob:https://${ID}.invalid/uuid-1234`),
		`blob:chrome-extension://${ID}/uuid-1234`,
	);
	assert.equal(
		mod.shown('https://example.com/page'),
		'https://example.com/page',
	);
	assert.equal(mod.shown('short'), 'short');
});

test('getterLike, setterLike, and methodLike preserve names, lengths, this-binding, and call masking.native', () => {
	const obj = { value: 10 };
	const get = mod.getterLike('href', function () {
		return this.value;
	});
	const set = mod.setterLike('href', function (v) {
		this.value = v;
	});
	const call = mod.methodLike({ name: 'open', length: 2 }, function (args) {
		return { self: this, args };
	});

	Object.defineProperty(obj, 'href', { get, set, configurable: true });
	assert.equal(obj.href, 10);
	obj.href = 42;
	assert.equal(obj.href, 42);

	assert.equal(get.name, 'get href');
	assert.equal(set.name, 'set href');
	assert.equal(call.name, 'open');
	assert.equal(call.length, 2);
	assert.deepEqual(call.call(obj, 'a', 'b'), { self: obj, args: ['a', 'b'] });
	assert.deepEqual(
		masked.map((m) => m[1]),
		['get href', 'set href', 'open'],
	);
});
