import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadSrcset() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/srcset.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('parseSrcset handles empty, bare URL, descriptors, float density, and commas inside URLs', async () => {
	const { parseSrcset } = await loadSrcset();

	assert.deepEqual(parseSrcset(''), []);
	assert.deepEqual(parseSrcset('   , , \n\t '), []);
	assert.deepEqual(parseSrcset('https://img.example/a.png'), [
		{ url: 'https://img.example/a.png' },
	]);
	assert.deepEqual(
		parseSrcset(
			'  a.png 1x,\n\tb.png   1.5x ,\r\n c.png 640w , d.png 480h , e.png 2w 3h 2.5x ',
		),
		[
			{ url: 'a.png', density: 1 },
			{ url: 'b.png', density: 1.5 },
			{ url: 'c.png', width: 640 },
			{ url: 'd.png', height: 480 },
			{ url: 'e.png', width: 2, height: 3, density: 2.5 },
		],
	);
	assert.deepEqual(
		parseSrcset(
			'https://cdn.example/f_auto,q_80,w_400/pic.jpg 400w, data:image/png;base64,AAAA 2x',
		),
		[
			{ url: 'https://cdn.example/f_auto,q_80,w_400/pic.jpg', width: 400 },
			{ url: 'data:image/png;base64,AAAA', density: 2 },
		],
	);
});

test('parseSrcset skips malformed descriptors and respects parenthesized descriptor commas', async () => {
	const { parseSrcset } = await loadSrcset();

	assert.deepEqual(
		parseSrcset('bare.png, , next.png foo (a,b) 3x, tail.png,,,'),
		[{ url: 'bare.png' }, { url: 'next.png', density: 3 }, { url: 'tail.png' }],
	);
	assert.deepEqual(parseSrcset('nan.png abcx w'), [{ url: 'nan.png' }]);
});

test('stringifySrcset roundtrips parsed candidates and drops empty URLs', async () => {
	const { parseSrcset, stringifySrcset } = await loadSrcset();

	const input =
		'https://cdn.example/f_auto,q_80/pic.jpg 400w, data:image/gif;base64,R0lGODlhAQABAAAAACw= 1.5x, plain.png';
	const parsed = parseSrcset(input);
	assert.equal(stringifySrcset(parsed), input);

	assert.equal(
		stringifySrcset([
			{ url: 'a.png', width: 100, height: 50, density: 2 },
			{ url: '' },
		]),
		'a.png 100w 50h 2x, ',
	);
});
