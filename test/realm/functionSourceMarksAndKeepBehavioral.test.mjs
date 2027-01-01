import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadFunctionSource() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/functionSource.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('sourceKey, functionMark, keepSource, keptText, originalSource, and nativeSource roundtrip cleanly', async () => {
	const {
		sourceKey,
		functionMark,
		keepSource,
		keptText,
		originalSource,
		nativeSource,
	} = await loadFunctionSource();

	const src = 'const x = 1;\nfunction add(a, b) { return a + b; }\n';
	const key = sourceKey(src);
	assert.match(key, /^[0-9a-z]{9}$/);
	assert.equal(key, sourceKey(src));
	assert.notEqual(key, sourceKey(`${src} `));

	const start = src.indexOf('function add');
	const end = src.indexOf('\n', start);
	const fnText = src.slice(start, end);
	const mark = functionMark(key, start, end);
	assert.equal(
		mark,
		`/*${key}.${start.toString(36)}.${(end - start).toString(36)}*/`,
	);

	// Unknown key returns null from keptText and originalSource
	assert.equal(keptText('zzzzzzzzz'), null);

	keepSource(key, src);
	assert.deepEqual(keptText(key), [src, undefined]);

	// Marked native string recovers exact original function source
	const marked = `function add${mark}(a, b) { return a + b; }`;
	assert.equal(originalSource(marked), fnText);

	// Unmarked function returns null from originalSource
	assert.equal(originalSource('function plain(a) { return a; }'), null);

	// nativeSource returns Function.prototype.toString output
	function sample(a) {
		return a + 1;
	}
	assert.equal(nativeSource(sample), Function.prototype.toString.call(sample));
});
