import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					ApiError,
					copy,
					messageOf,
					urlFiltersMatch,
				} from './src/extensions/runtime/context.ts';
				export { useNatives } from './src/extensions/runtime/natives.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const mod = await loadBundle();
mod.useNatives({ JSON, Error });

test('urlFiltersMatch enforces host, path, and query conditions and treats empty filter lists as match-all', () => {
	assert.equal(mod.urlFiltersMatch([], 'https://example.com/'), true);
	assert.equal(mod.urlFiltersMatch(undefined, 'not-a-url'), true);
	assert.equal(
		mod.urlFiltersMatch([{ hostEquals: 'a.test' }], 'not-a-url'),
		false,
	);

	assert.equal(
		mod.urlFiltersMatch(
			[{ hostContains: '.example', pathPrefix: '/app', queryContains: 'v=2' }],
			'https://sub.example.com/app/index?v=2#frag',
		),
		true,
	);
	assert.equal(
		mod.urlFiltersMatch(
			[
				{
					hostEquals: 'SUB.EXAMPLE.COM',
					pathSuffix: '.html',
					queryEquals: 'a=1',
				},
			],
			'https://sub.example.com/page.html?a=1',
		),
		true,
	);
	assert.equal(
		mod.urlFiltersMatch(
			[{ hostPrefix: 'www.', queryPrefix: 'q=' }],
			'https://sub.example.com/?q=hi',
		),
		false,
	);
});

test('messageOf and copy handle errors, strings, and plain JSON cloning', () => {
	assert.equal(mod.messageOf(new mod.ApiError('boom')), 'boom');
	assert.equal(mod.messageOf('plain'), 'plain');

	const orig = { a: 1, nested: [2, 3] };
	const cloned = mod.copy(orig);
	assert.deepEqual(cloned, orig);
	cloned.nested.push(4);
	assert.equal(orig.nested.length, 2);
});
