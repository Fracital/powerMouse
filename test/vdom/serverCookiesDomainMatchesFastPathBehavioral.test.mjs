import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCookies() {
	const built = await esbuild.build({
		entryPoints: ['src/server/Cookies.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('domainMatches avoids dot-prefix allocation while preserving RFC 6265 semantics', async () => {
	const src = readFileSync('src/server/Cookies.ts', 'utf8');
	const fnMatch = src.match(
		/export function domainMatches\(host: string, domain: string\): boolean \{[\s\S]*?\n\}/,
	);
	assert.ok(fnMatch, 'expected domainMatches function');
	assert.match(fnMatch[0], /host\.charCodeAt\(hLen - dLen - 1\) === 46/);
	assert.doesNotMatch(fnMatch[0], /host\.endsWith\(`\.\$\{domain\}`\)/);

	const { domainMatches } = await loadCookies();
	const cases = [
		['example.com', 'example.com', true],
		['sub.example.com', 'example.com', true],
		['a.b.example.com', 'example.com', true],
		['notexample.com', 'example.com', false],
		['example.com', 'sub.example.com', false],
		['127.0.0.1', '0.1', false],
		['127.0.0.1', '127.0.0.1', true],
		['[::1]', '::1', false],
		['.example.com', 'example.com', true],
		['a.', '', true],
		['', 'example.com', false],
	];

	for (const [host, domain, expected] of cases) {
		assert.equal(
			domainMatches(host, domain),
			expected,
			`domainMatches(${JSON.stringify(host)}, ${JSON.stringify(domain)})`,
		);
	}
});
