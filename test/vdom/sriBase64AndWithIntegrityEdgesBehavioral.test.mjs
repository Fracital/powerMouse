import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					INTEGRITY_MARK,
					NO_INTEGRITY,
					base64Standard,
					integrityMark,
					markIntegrity,
					withIntegrityMark,
					splitIntegrityMark,
					strongestItems,
				} from './src/sri.ts';
				export {
					CACHE_MARK,
					CACHE_MARK_SHAPE,
					MARKED_KINDS,
					OPAQUE_MARK,
					setCacheMarkSource,
					realmCacheMark,
					splitCacheMark,
				} from './src/memoryMark.ts';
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

const mod = await loadModules();

describe('src/sri.ts and src/memoryMark.ts edge cases', () => {
	test('base64Standard, integrityMark, and strongestItems handle options, ties, and invalid tokens', () => {
		assert.equal(mod.base64Standard('ab-c_d'), 'ab+c/d==');
		assert.equal(mod.base64Standard('ab-c_d==='), 'ab+c/d==');
		assert.equal(mod.base64Standard('abcd'), 'abcd');
		assert.equal(mod.base64Standard('abc='), 'abc=');

		assert.equal(mod.integrityMark(null), '');
		assert.equal(mod.integrityMark(undefined), '');
		assert.equal(mod.integrityMark(''), mod.INTEGRITY_MARK + mod.NO_INTEGRITY);
		assert.equal(
			mod.integrityMark('SHA256-abcd md5-xyz'),
			mod.INTEGRITY_MARK + mod.NO_INTEGRITY,
		);
		assert.equal(
			mod.integrityMark('sha-256-ab+c/d==?ct=js  sha512-efgh'),
			';sri=256-ab-c_d.512-efgh',
		);

		assert.deepEqual(
			mod.strongestItems('sha256-aaa sha-384-bbb sha384-ccc?opt sha256-ddd'),
			[
				{ algorithm: 'sha384', digest: 'bbb=' },
				{ algorithm: 'sha384', digest: 'ccc=' },
			],
		);
		assert.deepEqual(mod.strongestItems('invalid-only'), []);
	});

	test('withIntegrityMark guards non-routes, wrong directory, missing slash, and duplicate marks', () => {
		const mark = ';sri=256-abcd';
		assert.equal(
			mod.withIntegrityMark('https://proxy.test/p/js/a.js', '', '/p/'),
			'https://proxy.test/p/js/a.js',
		);
		assert.equal(
			mod.withIntegrityMark('data:text/javascript,1', mark, '/p/'),
			'data:text/javascript,1',
		);
		assert.equal(
			mod.withIntegrityMark('https://proxy.test', mark, '/p/'),
			'https://proxy.test',
		);
		assert.equal(
			mod.withIntegrityMark('https://proxy.test?a=/p/js/x', mark, '/p/'),
			'https://proxy.test?a=/p/js/x',
		);
		assert.equal(
			mod.withIntegrityMark('https://proxy.test#/p/js/x', mark, '/p/'),
			'https://proxy.test#/p/js/x',
		);
		assert.equal(
			mod.withIntegrityMark('https://proxy.test/other/js/a.js', mark, '/p/'),
			'https://proxy.test/other/js/a.js',
		);
		assert.equal(
			mod.withIntegrityMark('https://proxy.test/p/js', mark, '/p/'),
			'https://proxy.test/p/js',
		);
		assert.equal(
			mod.withIntegrityMark(
				'https://proxy.test/p/js;sri=512-old/a.js',
				mark,
				'/p/',
			),
			'https://proxy.test/p/js;sri=512-old/a.js',
		);
		assert.equal(
			mod.markIntegrity(
				'https://proxy.test/p/binary;m=xyz/img.png',
				'sha256-ab+c',
				'/p/',
			),
			'https://proxy.test/p/binary;m=xyz;sri=256-ab-c/img.png',
		);
		assert.deepEqual(mod.splitIntegrityMark('js;sri=256-ab'), ['js', '256-ab']);
		assert.deepEqual(mod.splitIntegrityMark('js'), ['js', '']);
	});

	test('memoryMark shape, marked kinds, opaque mark, and realmCacheMark lifecycle', () => {
		assert.equal(mod.CACHE_MARK, ';m=');
		assert.equal(mod.OPAQUE_MARK, 'o');
		assert.equal(mod.MARKED_KINDS.has('binary'), true);
		assert.equal(mod.MARKED_KINDS.has('binary:set'), true);
		assert.equal(mod.MARKED_KINDS.has('js'), false);

		assert.equal(mod.CACHE_MARK_SHAPE.test('a'), true);
		assert.equal(mod.CACHE_MARK_SHAPE.test('A'.repeat(64)), true);
		assert.equal(mod.CACHE_MARK_SHAPE.test(''), false);
		assert.equal(mod.CACHE_MARK_SHAPE.test('A'.repeat(65)), false);
		assert.equal(mod.CACHE_MARK_SHAPE.test('ab;cd'), false);
		assert.equal(mod.CACHE_MARK_SHAPE.test('ab/cd'), false);
		assert.equal(mod.CACHE_MARK_SHAPE.test('ab#cd'), false);

		assert.deepEqual(mod.splitCacheMark('binary;m=abc'), ['binary', 'abc']);
		assert.deepEqual(mod.splitCacheMark('binary'), ['binary', '']);

		mod.setCacheMarkSource(() => 'siteMark1');
		assert.equal(mod.realmCacheMark(), 'siteMark1');
		mod.setCacheMarkSource(null);
		assert.equal(mod.realmCacheMark(), '');
	});
});
