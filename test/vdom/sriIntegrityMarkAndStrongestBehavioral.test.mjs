import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import esbuild from 'esbuild';

async function loadSri() {
	const entry = path.resolve('src/sri.ts');
	const res = await esbuild.build({
		stdin: {
			contents: `export { INTEGRITY_MARK, NO_INTEGRITY, base64Standard, integrityMark, markIntegrity, splitIntegrityMark, strongestItems } from ${JSON.stringify(entry)};`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = res.outputFiles[0].text;
	const b64 = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/sri.ts integrityMark, base64Standard, splitIntegrityMark, and strongestItems', () => {
	it('formats integrity marks in base64url, ignores unknown algorithms, strips ?options, and returns ;sri=none when empty', async () => {
		const {
			INTEGRITY_MARK,
			NO_INTEGRITY,
			base64Standard,
			integrityMark,
			markIntegrity,
			splitIntegrityMark,
		} = await loadSri();

		assert.equal(integrityMark(null), '');
		assert.equal(integrityMark(undefined), '');
		assert.equal(integrityMark(''), INTEGRITY_MARK + NO_INTEGRITY);
		assert.equal(integrityMark('md5-AAAA== sha1-BBBB='), ';sri=none');

		assert.equal(base64Standard('ab-cd_ef'), 'ab+cd/ef');
		assert.equal(base64Standard('abc'), 'abc=');
		assert.equal(base64Standard('ab'), 'ab==');

		const mark = integrityMark('sha256-ab+cd/ef==?ct=text/js md5-xxxx');
		assert.equal(mark, ';sri=256-ab-cd_ef');

		const routed = markIntegrity(
			'https://proxy.test/stomp/abc/js/https://cdn.test/a.js',
			'sha-384-abcd',
			'/stomp/abc/',
		);
		assert.equal(
			routed,
			'https://proxy.test/stomp/abc/js;sri=384-abcd/https://cdn.test/a.js',
		);
		assert.deepEqual(splitIntegrityMark('js;sri=384-abcd'), ['js', '384-abcd']);
		assert.deepEqual(splitIntegrityMark('js'), ['js', '']);
	});

	it('keeps only the strongest algorithm items in strongestItems', async () => {
		const { strongestItems } = await loadSri();

		assert.deepEqual(strongestItems(''), []);
		assert.deepEqual(strongestItems('md5-aaaa sha1-bbbb'), []);
		assert.deepEqual(
			strongestItems('sha256-aaaa sha384-bbbb sha512-cccc sha-512-dddd'),
			[
				{ algorithm: 'sha512', digest: 'cccc' },
				{ algorithm: 'sha512', digest: 'dddd' },
			],
		);
		assert.deepEqual(strongestItems('sha256-ab-cd_ef sha384-gh'), [
			{ algorithm: 'sha384', digest: 'gh==' },
		]);
	});
});
