import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualURLSearchParams } from './src/realm/mdnWebPlatform.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('VirtualURLSearchParams supports append, set, delete, has, and sort', async () => {
	const { VirtualURLSearchParams } = await loadModules();
	const params = new VirtualURLSearchParams('b=2&a=1&b=3&c=4');

	assert.equal(params.size, 4);
	assert.equal(params.get('b'), '2');
	assert.deepEqual(params.getAll('b'), ['2', '3']);
	assert.equal(params.has('b'), true);
	assert.equal(params.has('b', '3'), true);
	assert.equal(params.has('b', '9'), false);

	params.append('a', '5');
	assert.deepEqual(params.getAll('a'), ['1', '5']);

	// set() replaces the first occurrence in place and removes later duplicates.
	params.set('b', '20');
	assert.deepEqual(params.getAll('b'), ['20']);
	assert.deepEqual(
		[...params.entries()],
		[
			['b', '20'],
			['a', '1'],
			['c', '4'],
			['a', '5'],
		],
	);

	// delete() with value removes only matching pairs.
	params.delete('a', '5');
	assert.deepEqual(params.getAll('a'), ['1']);

	params.delete('c');
	assert.equal(params.has('c'), false);

	params.append('a', '0');
	params.sort();
	assert.deepEqual(
		[...params.entries()],
		[
			['a', '1'],
			['a', '0'],
			['b', '20'],
		],
	);
});

test('VirtualURLSearchParams handles encoding, iteration, and forEach', async () => {
	const { VirtualURLSearchParams } = await loadModules();
	const params = new VirtualURLSearchParams([
		['q', 'hello world'],
		['plus', 'a+b'],
		['sym', '100%'],
	]);

	assert.equal(params.toString(), 'q=hello+world&plus=a%2Bb&sym=100%25');
	assert.deepEqual([...params.keys()], ['q', 'plus', 'sym']);
	assert.deepEqual([...params.values()], ['hello world', 'a+b', '100%']);

	const seen = [];
	const ctx = { tag: 'ctx' };
	params.forEach(function (value, key, self) {
		assert.equal(this, ctx);
		assert.equal(self, params);
		seen.push([key, value]);
	}, ctx);
	assert.deepEqual(seen, [
		['q', 'hello world'],
		['plus', 'a+b'],
		['sym', '100%'],
	]);

	// Empty / leading '?' inputs and invalid percent sequences.
	assert.equal(new VirtualURLSearchParams('?').toString(), '');
	assert.equal(new VirtualURLSearchParams('?k=%ZZ').get('k'), '%ZZ');
});
