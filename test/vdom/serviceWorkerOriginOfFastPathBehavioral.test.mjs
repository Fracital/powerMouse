import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import ts from 'typescript';

function loadOriginOf() {
	const src = readFileSync('src/server/serviceWorker.ts', 'utf8');
	const start = src.indexOf('function parseCanonicalHost(');
	const end = src.indexOf('function siteOf(', start);
	assert.ok(start !== -1 && end > start, 'originOf helpers not found');
	const js = ts.transpileModule(src.slice(start, end), {
		compilerOptions: {
			module: ts.ModuleKind.ESNext,
			target: ts.ScriptTarget.ES2022,
		},
	}).outputText;
	return new Function(`${js}\nreturn originOf;`)();
}

it('serviceWorker originOf matches new URL().origin across canonical and fallback URLs', () => {
	const originOf = loadOriginOf();
	const cases = [
		'https://example.com/a',
		'https://example.com',
		'http://cdn.example.org?x=1',
		'https://sub.example.com#h',
		'wss://chat.example.com/ws',
		'ws://local.example.com/s',
		'https://example.com:8443/a',
		'https://EXAMPLE.com/a',
		'https://127.0.0.1/a',
		'https://user@example.com/a',
		'data:text/html,hi',
		'about:blank',
	];
	for (const u of cases) {
		assert.equal(originOf(u), new URL(u).origin, u);
	}
	assert.throws(() => originOf('not a url'));
	assert.throws(() => originOf('https://xn--/a'));
	assert.throws(() => originOf('https://xn--9999999999999999999999999.com/'));
	assert.equal(originOf('https://example.com/xn--ok'), 'https://example.com');
});
