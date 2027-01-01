import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import esbuild from 'esbuild';

async function loadUrlShape() {
	const entry = path.resolve('src/urlShape.ts');
	const res = await esbuild.build({
		stdin: {
			contents: `export { beforeFragment, fragmentOf, queryOf, dataBody, withQuery, unresolvable } from ${JSON.stringify(entry)};`,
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

describe('src/urlShape.ts URL serialization helpers', () => {
	it('preserves empty queries and fragments in beforeFragment, fragmentOf, queryOf, and withQuery', async () => {
		const { beforeFragment, fragmentOf, queryOf, withQuery } =
			await loadUrlShape();

		assert.equal(
			beforeFragment('https://example.test/p?#frag'),
			'https://example.test/p?',
		);
		assert.equal(
			beforeFragment(new URL('https://example.test/p#')),
			'https://example.test/p',
		);

		assert.equal(fragmentOf('https://example.test/p#'), '#');
		assert.equal(fragmentOf('https://example.test/p#top'), '#top');
		assert.equal(fragmentOf('https://example.test/p'), '');

		assert.equal(queryOf('https://example.test/p?'), '?');
		assert.equal(queryOf('https://example.test/p?a=1#h'), '?a=1');
		assert.equal(queryOf('https://example.test/p#?notquery'), '');
		assert.equal(queryOf('https://example.test/p'), '');

		assert.equal(
			withQuery(new URL('https://example.test/p?old=1#h'), '?new=2').href,
			'https://example.test/p?new=2#h',
		);
		assert.equal(
			withQuery(new URL('https://example.test/p?old=1#h'), '?').href,
			'https://example.test/p?#h',
		);
		assert.equal(
			withQuery(new URL('https://example.test/p?old=1#h'), '').href,
			'https://example.test/p#h',
		);
	});

	it('extracts dataBody up to fragment and detects unresolvable URLs', async () => {
		const { dataBody, unresolvable } = await loadUrlShape();

		assert.equal(
			dataBody(new URL('data:text/plain,hello?world#frag')),
			'text/plain,hello?world',
		);
		assert.equal(
			dataBody(new URL('data:text/plain;base64,SGVsbG8=#end')),
			'text/plain;base64,SGVsbG8=',
		);
		assert.equal(dataBody(new URL('data:,abc')), ',abc');

		assert.equal(unresolvable('https://', 'https://example.test/'), true);
		assert.equal(unresolvable('//:0', 'https://example.test/'), true);
		assert.equal(unresolvable('/relative', 'https://example.test/'), false);
		assert.equal(unresolvable('a b', 'https://example.test/'), false);
	});
});
