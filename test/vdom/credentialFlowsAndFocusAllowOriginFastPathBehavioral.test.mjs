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

test('credentialFlows originOf uses fastCanonicalOrigin with exact URL fallback', async () => {
	const src = fs.readFileSync('src/inject/dom/credentialFlows.ts', 'utf8');
	assert.match(
		src,
		/import\s*\{\s*fastCanonicalOrigin\s*\}\s*from\s*'\.\.\/\.\.\/urlShape';/,
	);
	assert.match(
		src,
		/const originOf = \(url: string\): string =>\s*fastCanonicalOrigin\(url\) \?\? new URL\(url\)\.origin;/,
	);

	const fastCanonicalOrigin = await loadFastCanonicalOrigin();
	let urlCalls = 0;
	const CountingURL = class extends URL {
		constructor(input) {
			urlCalls++;
			super(input);
		}
	};
	const originOf = (url) =>
		fastCanonicalOrigin(url) ?? new CountingURL(url).origin;

	assert.equal(
		originOf('https://idp.example.com/fedcm.json'),
		'https://idp.example.com',
	);
	assert.equal(originOf('http://rp.example.com/cb'), 'http://rp.example.com');
	assert.equal(urlCalls, 0);

	assert.equal(
		originOf('https://IDP.EXAMPLE.COM:443/fedcm.json'),
		'https://idp.example.com',
	);
	assert.equal(originOf('data:text/plain,hi'), 'null');
	assert.throws(() => originOf('not-a-url'), TypeError);
	assert.equal(urlCalls, 3);
});

test('focusAllow reuses fastCanonicalOrigin in unrecognized and matches with exact fallback', async () => {
	const src = fs.readFileSync('src/inject/dom/focusAllow.ts', 'utf8');
	assert.match(
		src,
		/import\s*\{\s*fastCanonicalOrigin\s*\}\s*from\s*'\.\.\/\.\.\/urlShape';/,
	);
	assert.match(
		src,
		/if \(fastCanonicalOrigin\(token\) !== null\) return false;/,
	);
	assert.match(
		src,
		/const fast = fastCanonicalOrigin\(token\);\s*if \(fast !== null\) return fast === target;/,
	);

	const fastCanonicalOrigin = await loadFastCanonicalOrigin();
	let urlCalls = 0;
	const CountingURL = class extends URL {
		constructor(input) {
			urlCalls++;
			super(input);
		}
	};

	const unrecognizedMatch = src.match(
		/function unrecognized\(token: string\): boolean \{[\s\S]*?\n\}/,
	);
	const matchesMatch = src.match(/function matches\([\s\S]*?\n\}/);
	assert.ok(unrecognizedMatch && matchesMatch);

	const unrecFn = unrecognizedMatch[0].replace(
		'function unrecognized(token: string): boolean',
		'function unrecognized(token)',
	);
	const matchFn = matchesMatch[0].replace(
		/function matches\([\s\S]*?\): boolean/,
		'function matches(allowlist, target, self)',
	);
	const { unrecognized, matches } = new Function(
		'fastCanonicalOrigin',
		'URL',
		`${unrecFn}\n${matchFn}\nreturn { unrecognized, matches };`,
	)(fastCanonicalOrigin, CountingURL);

	assert.equal(unrecognized('https://child.example.com'), false);
	assert.equal(
		matches(
			['https://child.example.com'],
			'https://child.example.com',
			'https://parent.test',
		),
		true,
	);
	assert.equal(
		matches(
			['https://other.example.com'],
			'https://child.example.com',
			'https://parent.test',
		),
		false,
	);
	assert.equal(urlCalls, 0);

	// Fallback handles default port / uppercase, opaque schemes, and malformed tokens.
	assert.equal(
		matches(
			['https://CHILD.EXAMPLE.COM:443'],
			'https://child.example.com',
			'https://parent.test',
		),
		true,
	);
	assert.equal(unrecognized('data:text/html,hi'), true);
	assert.equal(unrecognized('bad token'), true);
	assert.equal(unrecognized('https://*.example.com'), true);
	assert.equal(unrecognized('blob:https://example.com/1'), true);
	assert.equal(urlCalls, 4);
});
