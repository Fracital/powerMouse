import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadOrigin() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { cleanPath } from './src/extensions/origin.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

function refCleanPath(path) {
	const raw = String(path);
	const q = raw.indexOf('?');
	const h = raw.indexOf('#');
	const end = q === -1 ? h : h === -1 || q < h ? q : h;
	const base = end === -1 ? raw : raw.slice(0, end);
	const parts = [];
	for (const part of base.split('/')) {
		if (!part || part === '.') continue;
		if (part === '..') parts.pop();
		else parts.push(part);
	}
	return parts.join('/');
}

test('cleanPath fast path matches reference splitting implementation', async () => {
	const { cleanPath } = await loadOrigin();
	const cases = [
		'',
		'/',
		'///',
		'.',
		'..',
		'/.',
		'/..',
		'./a',
		'../a',
		'a/b/c.js',
		'/a/b/c.js',
		'///icons/icon16.png',
		'a/b/c.js?v=1&x=2',
		'/a/b/c.js#hash',
		'a/b/c.js#hash?v=1',
		'a/b/c.js?v=1#hash',
		'a/b/',
		'a//b/c.js',
		'a/./b/c.js',
		'a/../b/c.js',
		'a/b/.',
		'a/b/..',
		'a/b/.hidden',
		'a/b/..hidden',
		'a/b/file.min.js',
		'a/b/x...y/z',
		'popup.html',
		'/popup.html',
		'?only=query',
		'#only=hash',
		'/?q=1',
		'/../secret',
		'a/b/../../..',
		'a/b/../../c/d.html?x=1#y',
		123,
		null,
		undefined,
	];

	for (const input of cases) {
		assert.equal(
			cleanPath(input),
			refCleanPath(input),
			`mismatch for ${JSON.stringify(input)}`,
		);
	}
});
