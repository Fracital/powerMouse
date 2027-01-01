import assert from 'node:assert/strict';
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

const { badPort } = await loadModule('src/server/badPorts.ts');
const { parseRefresh } = await loadModule('src/refresh.ts');
const {
	capitalizeHeader,
	capitalizeHeaders,
	isStandardHeader,
	rewriteLinkHeader,
} = await loadModule('src/headers.ts');

describe('src/server/badPorts, src/refresh, and src/headers behavioral', () => {
	test('badPort blocks Fetch bad ports and allows standard/custom ports', () => {
		assert.equal(badPort(new URL('http://example.com:22/')), true);
		assert.equal(badPort(new URL('https://example.com:6667/')), true);
		assert.equal(badPort(new URL('http://example.com:10080/')), true);
		assert.equal(badPort(new URL('https://example.com/')), false);
		assert.equal(badPort(new URL('http://example.com:8080/')), false);
		assert.equal(badPort(new URL('https://example.com:443/')), false);
	});

	test('parseRefresh handles HTML5 time, separators, quotes, NBSP, and missing url=', () => {
		assert.deepEqual(parseRefresh('5'), { time: '5', url: null });
		assert.deepEqual(parseRefresh(' 10 ; URL="https://example.com/a" '), {
			time: '10',
			url: 'https://example.com/a',
		});
		assert.deepEqual(parseRefresh("3, url='https://example.com/b"), {
			time: '3',
			url: 'https://example.com/b',
		});
		assert.deepEqual(parseRefresh('5abc; https://example.com/c'), {
			time: '5abc',
			url: 'https://example.com/c',
		});
		assert.deepEqual(parseRefresh('0; url=\u00a0javascript:alert(1)'), {
			time: '0',
			url: '\u00a0javascript:alert(1)',
		});
		assert.deepEqual(parseRefresh('5; url='), { time: '5', url: null });
	});

	test('headers helpers capitalize standard headers and rewrite Link headers with SRI handling', () => {
		assert.equal(capitalizeHeader('content-type'), 'Content-Type');
		assert.equal(capitalizeHeader('x-custom-foo'), 'x-custom-foo');
		assert.equal(isStandardHeader('Sec-Fetch-Mode'), true);
		assert.equal(isStandardHeader('x-not-standard'), false);

		const rawHeaders = capitalizeHeaders(
			new Headers({ 'content-type': 'text/html', 'x-my': '1' }),
		);
		assert.deepEqual(rawHeaders, [
			['Content-Type', 'text/html'],
			['x-my', '1'],
		]);

		const rewritten = rewriteLinkHeader(
			'<https://a.example/s.css>; rel=preload; as="style"; integrity="sha256-AbC="',
			(target, params, raw) => {
				assert.equal(target, 'https://a.example/s.css');
				assert.equal(params.as, 'style');
				assert.equal(raw.integrity, 'sha256-AbC=');
				return { href: '/proxied/s.css', rewritten: true };
			},
		);
		assert.equal(rewritten, '</proxied/s.css>; rel=preload; as="style"');

		const kept = rewriteLinkHeader(
			'<https://a.example/b.bin>; rel=preload; integrity="sha256-XyZ="',
			() => ({ href: '/proxied/b.bin', rewritten: false }),
		);
		assert.equal(
			kept,
			'</proxied/b.bin>; rel=preload; integrity="sha256-XyZ="',
		);

		// Throwing route callback preserves original entry.
		const unchanged = rewriteLinkHeader('<https://bad/>; rel=preload', () => {
			throw new Error('fail');
		});
		assert.equal(unchanged, '<https://bad/>; rel=preload');
	});
});
