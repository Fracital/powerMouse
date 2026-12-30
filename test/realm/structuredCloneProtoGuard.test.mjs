import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadRealmModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('virtualStructuredClone preserves own __proto__ data property without mutating prototype', async () => {
	const mod = await loadRealmModule('src/realm/mdnWebPlatform.ts');
	const src = JSON.parse('{"__proto__":{"polluted":true},"safe":1}');
	const cloned = mod.virtualStructuredClone(src);

	assert.equal(Object.getPrototypeOf(cloned), Object.prototype);
	assert.equal(cloned.polluted, undefined);
	assert.equal(Object.hasOwn(cloned, '__proto__'), true);
	const desc = Object.getOwnPropertyDescriptor(cloned, '__proto__');
	assert.deepEqual(desc?.value, { polluted: true });
	assert.equal(desc?.enumerable, true);
	assert.equal(cloned.safe, 1);

	const arr = [1];
	Object.defineProperty(arr, '__proto__', {
		value: { arrayPolluted: true },
		enumerable: true,
		writable: true,
		configurable: true,
	});
	const clonedArr = mod.virtualStructuredClone(arr);
	assert.equal(Object.getPrototypeOf(clonedArr), Array.prototype);
	assert.equal(clonedArr.arrayPolluted, undefined);
	assert.equal(Object.hasOwn(clonedArr, '__proto__'), true);
	assert.deepEqual(
		Object.getOwnPropertyDescriptor(clonedArr, '__proto__')?.value,
		{
			arrayPolluted: true,
		},
	);
});
