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
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('shown translates emulated extension and blob URLs and leaves others unchanged', async () => {
	const { shown } = await loadPresent();
	const id = 'a'.repeat(32);

	assert.equal(shown('https://example.test/page'), 'https://example.test/page');
	assert.equal(shown('short.invalid'), 'short.invalid');
	assert.equal(
		shown(`https://${id}.invalid/popup.html?x=1#h`),
		`chrome-extension://${id}/popup.html?x=1#h`,
	);
	assert.equal(
		shown(`blob:https://${id}.invalid/uuid-1234`),
		`blob:chrome-extension://${id}/uuid-1234`,
	);
});

test('getterLike, setterLike, and methodLike preserve names, lengths, receiver, and masking calls', async () => {
	const { getterLike, masking, methodLike, setterLike, useNatives } =
		await loadPresent();

	useNatives({
		Reflect,
		defineProperty: Object.defineProperty,
		getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
	});
	const masked = [];
	const origMask = masking.native;
	masking.native = (fn, name) => masked.push([fn, name]);
	try {
		const target = { val: 5 };
		const getter = getterLike('href', function () {
			return this.val * 2;
		});
		const setter = setterLike('href', function (v) {
			this.val = v;
		});
		const method = methodLike({ name: 'assign', length: 1 }, function (args) {
			this.val += args[0] + args[1];
			return this.val;
		});

		Object.defineProperty(target, 'href', {
			get: getter,
			set: setter,
			configurable: true,
		});
		assert.equal(target.href, 10);
		target.href = 7;
		assert.equal(target.val, 7);
		assert.equal(getter.name, 'get href');
		assert.equal(setter.name, 'set href');

		assert.equal(method.name, 'assign');
		assert.equal(method.length, 1);
		assert.equal(method.call(target, 3, 4), 14);

		assert.deepEqual(
			masked.map((m) => m[1]),
			['get href', 'set href', 'assign'],
		);
		assert.equal(masked[0][0], getter);
		assert.equal(masked[1][0], setter);
		assert.equal(masked[2][0], method);
	} finally {
		masking.native = origMask;
	}
});
