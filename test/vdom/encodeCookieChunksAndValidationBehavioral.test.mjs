import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadEncodeCookie() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					validCookie,
					encodeCookie,
					decodeCookie,
					SYNC_CHUNK,
					splitAnswer,
					joinAnswer,
				} from './src/encodeCookie.ts';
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

test('encodeCookie and decodeCookie roundtrip ASCII, specials, unicode, and surrogates', async () => {
	const { validCookie, encodeCookie, decodeCookie } = await loadEncodeCookie();

	const samples = [
		'',
		'simple=value',
		'semi;comma,space quote"slash\\percent%',
		'ctrl\x00\x07\x1b\x1f\x7f',
		'utf8 cafe-\u00e9 \u4e2d\u6587 \u{1f600}',
		'lone-\ud800-and-\udfff',
	];

	for (const sample of samples) {
		const encoded = encodeCookie(sample);
		assert.equal(decodeCookie(encoded), sample);
	}

	assert.equal(validCookie('a;b'), false);
	assert.equal(validCookie('a,b'), false);
	assert.equal(validCookie('a b'), false);
	assert.equal(validCookie('a"b'), false);
	assert.equal(validCookie('abdef123'), true);
});

test('splitAnswer and joinAnswer reconstruct multi-chunk answers across prefix isolation', async () => {
	const { SYNC_CHUNK, splitAnswer, joinAnswer } = await loadEncodeCookie();

	const id = 'req42';
	const payload = 'x'.repeat(SYNC_CHUNK * 2 + 123);
	const pairs = splitAnswer(id, payload);
	assert.ok(pairs.length >= 3);

	const header = pairs
		.map(([k, v]) => `${k}=${v}`)
		.concat(['other=ignore', 'req99=wrong'])
		.join('; ');

	const joined = joinAnswer(header, id);
	assert.ok(joined);
	assert.equal(joined.value, payload);
	assert.equal(joined.names.length, pairs.length);
	assert.equal(joinAnswer(header, 'missing'), null);

	// Small single-chunk answer roundtrips cleanly.
	const small = splitAnswer('s1', 'hello');
	assert.equal(small.length, 1);
	assert.deepEqual(joinAnswer(`${small[0][0]}=${small[0][1]}`, 's1'), {
		value: 'hello',
		names: ['s1'],
	});
});
