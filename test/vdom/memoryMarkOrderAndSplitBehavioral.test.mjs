import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export * from './src/memoryMark.ts';
				export { splitIntegrityMark } from './src/sri.ts';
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
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const {
	CACHE_MARK,
	CACHE_MARK_SHAPE,
	MARKED_KINDS,
	OPAQUE_MARK,
	realmCacheMark,
	setCacheMarkSource,
	splitCacheMark,
	splitIntegrityMark,
} = await loadModules();

describe('memoryMark canonical ordering, source, and shape', () => {
	test('splitCacheMark splits ;m= and composes with splitIntegrityMark in canonical ;m= then ;sri= order', () => {
		assert.equal(CACHE_MARK, ';m=');
		assert.deepEqual(splitCacheMark('binary'), ['binary', '']);
		assert.deepEqual(splitCacheMark('binary;m=abc_123'), ['binary', 'abc_123']);

		const [withoutSri, sri] = splitIntegrityMark('binary;m=xyz;sri=256-abc');
		assert.equal(sri, '256-abc');
		const [baseKind, mark] = splitCacheMark(withoutSri);
		assert.equal(baseKind, 'binary');
		assert.equal(mark, 'xyz');

		// Confirm canonical order assumption: calling splitCacheMark first leaves ;sri= attached.
		assert.deepEqual(splitCacheMark('binary;m=xyz;sri=256-abc'), [
			'binary',
			'xyz;sri=256-abc',
		]);
	});

	test('realmCacheMark, MARKED_KINDS, and CACHE_MARK_SHAPE enforce expected contracts', () => {
		assert.equal(realmCacheMark(), '');
		setCacheMarkSource(() => 'siteMark_1');
		assert.equal(realmCacheMark(), 'siteMark_1');
		setCacheMarkSource(null);
		assert.equal(realmCacheMark(), '');

		assert.equal(MARKED_KINDS.has('binary'), true);
		assert.equal(MARKED_KINDS.has('binary:set'), true);
		assert.equal(MARKED_KINDS.has('js'), false);

		assert.equal(CACHE_MARK_SHAPE.test(OPAQUE_MARK), true);
		assert.equal(CACHE_MARK_SHAPE.test('abc-DEF_012'), true);
		assert.equal(CACHE_MARK_SHAPE.test(''), false);
		assert.equal(CACHE_MARK_SHAPE.test('bad;mark'), false);
		assert.equal(CACHE_MARK_SHAPE.test('bad/mark'), false);
	});
});
