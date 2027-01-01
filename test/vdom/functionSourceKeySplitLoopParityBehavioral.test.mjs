import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadFunctionSource() {
	const entry = path.resolve('src/functionSource.ts');
	const built = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

function refSourceKey(text, map) {
	let a = 0x811c9dc5;
	let b = 0x9747b28c;
	for (let i = 0; i < text.length; i++) {
		let c = text.charCodeAt(i);
		if (map && c < 128) c = map[c];
		a = Math.imul(a ^ c, 0x01000193);
		b = Math.imul(b ^ c, 0x5bd1e995);
		b ^= b >>> 13;
	}
	return (
		(a >>> 0).toString(36).padStart(7, '0') +
		((b >>> 0) % 1296).toString(36).padStart(2, '0')
	);
}

test('sourceKey split loop matches reference hash across empty, ASCII, non-ASCII, and mapped inputs', async () => {
	const { sourceKey } = await loadFunctionSource();

	const samples = [
		'',
		'a',
		'function f(x) { return x + 1; }',
		'caf\u00e9 \u4e2d\u6587 \ud83d\ude80 \ud800',
		'const s = "x";\n'.repeat(300),
	];
	for (const s of samples) {
		const k = sourceKey(s);
		assert.match(k, /^[0-9a-z]{9}$/);
		assert.equal(k, refSourceKey(s));
	}

	// Custom ASCII remap table (only remaps charCodes < 128)
	const map = Array.from({ length: 128 }, (_, i) => i);
	map[97] = 65; // 'a' -> 'A'
	map[98] = 66; // 'b' -> 'B'
	for (const s of samples) {
		assert.equal(sourceKey(s, map), refSourceKey(s, map));
	}
	assert.equal(sourceKey('ab\u4e2d', map), sourceKey('AB\u4e2d'));
});
