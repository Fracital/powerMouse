import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { fastCanonicalOrigin } = await loadModule('src/urlShape.ts');
const source = fs.readFileSync('src/vdom/ShadowFrame.ts', 'utf8');

function extractPagePathOf(tsSource) {
	const match =
		/\tprivate pagePathOf\(url: string\): string \{([\s\S]*?)\n\t\}/.exec(
			tsSource,
		);
	assert.ok(match, 'expected pagePathOf in src/vdom/ShadowFrame.ts');
	return new Function('url', 'fastCanonicalOrigin', match[1]);
}

function refPagePathOf(url) {
	try {
		const u = new URL(url);
		return u.pathname + u.search;
	} catch {
		return '';
	}
}

describe('src/vdom/ShadowFrame pagePathOf fast path', () => {
	test('matches new URL(url) pathname + search across canonical, trailing-?, dot, and edge URLs', () => {
		const pagePathOf = extractPagePathOf(source);
		const cases = [
			'https://example.com',
			'https://example.com/',
			'https://example.com/a/b?x=1#frag',
			'https://example.com/a/b?',
			'https://example.com/a/b?#frag',
			'https://example.com/a/./b',
			'https://example.com/a/../b',
			'https://example.com/a/%2e%2e/b',
			'https://example.com/a{b}c',
			"https://example.com/a'b",
			'https://example.com/a?q=1/..',
			'https://example.com:8443/p?k=v',
			'https://xn--bcher-kva.example/p',
			'not a url',
		];
		for (const input of cases) {
			assert.equal(
				pagePathOf(input, fastCanonicalOrigin),
				refPagePathOf(input),
				input,
			);
		}
	});
});
