import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadFastCanonicalOrigin() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { fastCanonicalOrigin } from './src/urlShape.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return (await import(url)).fastCanonicalOrigin;
}

test('calledNavigation originOf uses fastCanonicalOrigin with exact URL fallback semantics', async () => {
	const src = fs.readFileSync('src/inject/dom/calledNavigation.ts', 'utf8');
	assert.match(
		src,
		/import\s*\{\s*fastCanonicalOrigin\s*\}\s*from\s*'\.\.\/\.\.\/urlShape';/,
	);
	const match = src.match(
		/const originOf = \(url: string\) => \{[\s\S]*?\n\t\};/,
	);
	assert.ok(match, 'expected originOf definition in calledNavigation.ts');
	assert.match(match[0], /fastCanonicalOrigin\(url\)/);

	const fastCanonicalOrigin = await loadFastCanonicalOrigin();
	let urlCalls = 0;
	const CountingURL = class extends URL {
		constructor(input) {
			urlCalls++;
			super(input);
		}
	};
	const originOf = new Function(
		'fastCanonicalOrigin',
		'URL',
		`${match[0].replace(': string', '')}\nreturn originOf;`,
	)(fastCanonicalOrigin, CountingURL);

	// Fast path skips URL construction for canonical portless http(s) URLs.
	assert.equal(originOf('https://example.com/a/b?c=1'), 'https://example.com');
	assert.equal(originOf('http://example.org/page#hash'), 'http://example.org');
	assert.equal(urlCalls, 0);

	// Ported, non-canonical, and opaque/malformed URLs fall back cleanly to URL or 'null'.
	assert.equal(
		originOf('http://localhost:8080/page#hash'),
		'http://localhost:8080',
	);
	assert.equal(originOf('https://EXAMPLE.COM:443/x'), 'https://example.com');
	assert.equal(originOf('about:blank'), 'null');
	assert.equal(originOf('data:text/html,hi'), 'null');
	assert.equal(originOf('not a url'), 'null');
	assert.equal(urlCalls, 5);
});

test('calledFrames reuses fastCanonicalOrigin in pageFor, rebased, waiting, postMessage, and moved paths', async () => {
	const src = fs.readFileSync('src/inject/dom/calledFrames.ts', 'utf8');
	const pageForMatch = src.match(
		/const pageFor = \(referrer: string\) => \{[\s\S]*?\n\t\};/,
	);
	const rebasedMatch = src.match(
		/const rebased = \(routed: string, on: string\) => \{[\s\S]*?\n\t\};/,
	);
	assert.ok(pageForMatch, 'expected pageFor definition in calledFrames.ts');
	assert.ok(rebasedMatch, 'expected rebased definition in calledFrames.ts');
	assert.match(pageForMatch[0], /fastCanonicalOrigin\(referrer\)/);
	assert.match(
		rebasedMatch[0],
		/fastCanonicalOrigin\(on\) \?\? new URL\(on\)\.origin/,
	);
	assert.match(
		src,
		/\(fastCanonicalOrigin\(kid\.page\) \?\? new URL\(kid\.page\)\.origin\) !== origin/,
	);
	assert.match(
		src,
		/client\.fileRoutes\s*\?\s*'\*'\s*:\s*\(fastCanonicalOrigin\(kid\.page\) \?\? new URL\(kid\.page\)\.origin\)/,
	);
	assert.match(
		src,
		/const at = fastCanonicalOrigin\(moved\) \?\? new URL\(moved\)\.origin;/,
	);
	assert.match(
		src,
		/if \(at === \(fastCanonicalOrigin\(kid\.page\) \?\? new URL\(kid\.page\)\.origin\)\)/,
	);

	const fastCanonicalOrigin = await loadFastCanonicalOrigin();
	let urlCalls = 0;
	const CountingURL = class extends URL {
		constructor(input) {
			urlCalls++;
			super(input);
		}
	};
	const kidPage = 'https://slot1.test/stomp/call?x=1';
	const origins = ['https://slot1.test', 'https://slot2.test'];
	const pageOn = (at) => `${at}/stomp/call?x=1`;
	const pageFor = new Function(
		'fastCanonicalOrigin',
		'origins',
		'pageOn',
		'kidPage',
		'URL',
		`${pageForMatch[0].replace(': string', '')}\nreturn pageFor;`,
	)(fastCanonicalOrigin, origins, pageOn, kidPage, CountingURL);

	assert.equal(
		pageFor('https://slot2.test/foo/bar'),
		'https://slot2.test/stomp/call?x=1',
	);
	assert.equal(pageFor('https://other.test/foo'), kidPage);
	assert.equal(urlCalls, 0);

	// Fallback handles default port / uppercase and malformed referrer.
	assert.equal(
		pageFor('https://SLOT2.TEST:443/foo'),
		'https://slot2.test/stomp/call?x=1',
	);
	assert.equal(pageFor('bad referrer'), kidPage);
	assert.equal(urlCalls, 2);
});
