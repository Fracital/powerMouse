import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadWebPlatform() {
	const result = await esbuild.build({
		stdin: {
			contents: `export {
				virtualBtoa,
				virtualAtob,
				VirtualURLSearchParams,
			} from './src/realm/mdnWebPlatform.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(result.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/realm/mdnWebPlatform.ts base64 and URLSearchParams behavioral', () => {
	test('virtualBtoa and virtualAtob round-trip Latin1 strings, strip ASCII whitespace, and reject invalid input', async () => {
		const { virtualBtoa, virtualAtob } = await loadWebPlatform();

		assert.equal(virtualBtoa(''), '');
		assert.equal(virtualBtoa('f'), 'Zg==');
		assert.equal(virtualBtoa('fo'), 'Zm8=');
		assert.equal(virtualBtoa('foo'), 'Zm9v');
		assert.equal(virtualBtoa('\u00ff\u0000A'), '/wBB');

		assert.equal(virtualAtob(''), '');
		assert.equal(virtualAtob('Z g \n = ='), 'f');
		assert.equal(virtualAtob('Zm8'), 'fo');
		assert.equal(virtualAtob('Zm9v'), 'foo');
		assert.equal(virtualAtob('/wBB'), '\u00ff\u0000A');

		assert.throws(
			() => virtualBtoa('hi\u0100'),
			(err) => err.name === 'InvalidCharacterError',
		);
		assert.throws(
			() => virtualAtob('a'),
			(err) => err.name === 'InvalidCharacterError',
		);
		assert.throws(
			() => virtualAtob('Zm=v'),
			(err) => err.name === 'InvalidCharacterError',
		);
		assert.throws(
			() => virtualAtob('!@#$'),
			(err) => err.name === 'InvalidCharacterError',
		);
	});

	test('VirtualURLSearchParams parses initializers, supports get/set/append/delete/has/sort, and notifies listener', async () => {
		const { VirtualURLSearchParams } = await loadWebPlatform();

		const fromStr = new VirtualURLSearchParams('?a=1&b=hello+world&a=2&flag');
		assert.equal(fromStr.size, 4);
		assert.equal(fromStr.get('a'), '1');
		assert.deepEqual(fromStr.getAll('a'), ['1', '2']);
		assert.equal(fromStr.get('b'), 'hello world');
		assert.equal(fromStr.get('flag'), '');
		assert.equal(fromStr.get('missing'), null);
		assert.equal(fromStr.has('a', '2'), true);
		assert.equal(fromStr.has('a', '3'), false);

		let notifications = 0;
		fromStr._bind(() => {
			notifications++;
		});
		fromStr.set('a', 'only');
		assert.deepEqual(fromStr.getAll('a'), ['only']);
		fromStr.append('c', '3');
		fromStr.delete('flag');
		fromStr.delete('c', 'nope');
		assert.equal(fromStr.has('c', '3'), true);
		fromStr.delete('c', '3');
		assert.equal(fromStr.has('c'), false);
		assert.equal(notifications, 5);

		fromStr.sort();
		assert.equal(fromStr.toString(), 'a=only&b=hello+world');

		const fromObj = new VirtualURLSearchParams({ k: 'v', n: '2' });
		assert.equal(fromObj.get('k'), 'v');
		assert.equal(fromObj.get('n'), '2');

		assert.throws(
			() => new VirtualURLSearchParams([['only-one']]),
			/must only contain pair elements/,
		);
	});
});
