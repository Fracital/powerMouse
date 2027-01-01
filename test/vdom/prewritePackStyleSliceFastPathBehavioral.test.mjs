import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		entryPoints: ['src/prewrite.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('packStyle slice equality fast path round-trips edited, identical, and small stylesheets', async () => {
	const { packStyle, unpackStyle } = await loadModule();

	// Below PACKED_STYLE threshold returns raw output string
	const small = '.a{color:red;}';
	assert.equal(packStyle(small, '.a{color:blue;}'), '.a{color:blue;}');

	// Identical large stylesheet packs to single full-length range
	const rule = (i) =>
		`.rule-${i}{color:#123456;background:url(https://cdn.example/${i}.png);padding:8px;}`;
	let src = '';
	let out = '';
	for (let i = 0; i < 300; i++) {
		const r = rule(i);
		src += r;
		out +=
			i % 30 === 0
				? r.replace('https://cdn.example/', 'https://pxy.example/x/')
				: r;
	}
	assert.deepEqual(packStyle(src, src), [[0, src.length]]);
	assert.equal(unpackStyle(src, packStyle(src, src)), src);

	// Edited large stylesheet packs ranges + literal replacements and round-trips
	const packed = packStyle(src, out);
	assert.ok(Array.isArray(packed), 'expected packed array for sparse edits');
	assert.ok(
		packed.some((p) => Array.isArray(p)),
		'expected reused source ranges',
	);
	assert.ok(
		packed.some((p) => typeof p === 'string'),
		'expected edited literal pieces',
	);
	assert.equal(unpackStyle(src, packed), out);

	// Same-length single-char edit must not be treated as equal
	const sameLenOut = out.replace('color:#123456', 'color:#654321');
	const packedSameLen = packStyle(out, sameLenOut);
	assert.equal(unpackStyle(out, packedSameLen), sameLenOut);
});
