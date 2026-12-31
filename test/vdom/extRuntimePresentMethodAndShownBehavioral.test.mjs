import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					getterLike,
					methodLike,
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
	defineProperty: Object.defineProperty,
	getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
	Reflect,
});

test('shown maps emulated https and blob extension URLs to chrome-extension form', () => {
	const id = 'a'.repeat(32);
	assert.equal(
		mod.shown(`https://${id}.invalid/popup.html?x=1`),
		`chrome-extension://${id}/popup.html?x=1`,
	);
	assert.equal(
		mod.shown(`blob:https://${id}.invalid/1234-5678`),
		`blob:chrome-extension://${id}/1234-5678`,
	);
	assert.equal(mod.shown('https://example.com/a'), 'https://example.com/a');
	assert.equal(mod.shown('short'), 'short');
});

test('getterLike, setterLike, and methodLike preserve names, lengths, receiver, and masking calls', () => {
	const masked = [];
	const prevMask = mod.masking.native;
	mod.masking.native = (fn, name) => {
		masked.push(name);
		return fn;
	};
	try {
		const target = { v: 10 };
		const getter = mod.getterLike('value', function () {
			return this.v;
		});
		const setter = mod.setterLike('value', function (next) {
			this.v = next;
		});
		const method = mod.methodLike({ name: 'add', length: 2 }, function (args) {
			return this.v + args[0] + args[1];
		});

		assert.equal(getter.call(target), 10);
		setter.call(target, 25);
		assert.equal(target.v, 25);
		assert.equal(method.name, 'add');
		assert.equal(method.length, 2);
		assert.equal(method.call(target, 3, 4), 32);
		assert.deepEqual(masked, ['get value', 'set value', 'add']);
	} finally {
		mod.masking.native = prevMask;
	}
});
