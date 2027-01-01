import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const rootDir = fileURLToPath(new URL('../..', import.meta.url));

function loadHelpers() {
	const src = readFileSync(`${rootDir}/src/server/rewrites.ts`, 'utf8');
	const redirStart = src.indexOf('function rememberRedirect(');
	const redirEnd = src.indexOf('\n}', redirStart);
	const retStart = src.indexOf('function rememberReturn(');
	const retEnd = src.indexOf('\n}', retStart);
	assert.ok(
		redirStart > 0 && redirEnd > redirStart,
		'rememberRedirect missing',
	);
	assert.ok(retStart > 0 && retEnd > retStart, 'rememberReturn missing');

	const redirSrc = src.slice(redirStart, redirEnd + 2);
	const retSrc = src.slice(retStart, retEnd + 2);
	assert.match(redirSrc, /else break;/);
	assert.match(retSrc, /else break;/);

	const js = ts.transpileModule(`${redirSrc}\n${retSrc}`, {
		compilerOptions: {
			module: ts.ModuleKind.CommonJS,
			target: ts.ScriptTarget.ES2022,
		},
	}).outputText;
	return new Function(
		'redirectHops',
		'returns',
		'REDIRECT_HOP_TTL',
		'REDIRECT_HOPS_KEPT',
		'Date',
		`${js}; return { rememberRedirect, rememberReturn };`,
	);
}

test('rememberRedirect and rememberReturn sweep expired prefix and stop at first fresh entry', () => {
	const factory = loadHelpers();
	const TTL = 1000;
	const KEPT = 4;
	const now = 5000;
	const FakeDate = { now: () => now };

	const redirectHops = new Map([
		['old1', { at: 1000 }],
		['old2', { at: 3999 }],
		['fresh1', { at: 4500 }],
		['fresh2', { at: 4900 }],
	]);
	const returns = new Map([
		['r-old1', { at: 2000 }],
		['r-fresh1', { at: 4800 }],
	]);

	const { rememberRedirect, rememberReturn } = factory(
		redirectHops,
		returns,
		TTL,
		KEPT,
		FakeDate,
	);

	rememberRedirect('c1', 'ref', '/next', 'https://app.example/', { step: 1 });
	assert.equal(redirectHops.has('old1'), false);
	assert.equal(redirectHops.has('old2'), false);
	assert.equal(redirectHops.has('fresh1'), true);
	assert.equal(redirectHops.has('fresh2'), true);
	assert.equal(redirectHops.has('c1\nref\nhttps://app.example/next'), true);

	rememberReturn('r-new', { referrer: 'a', policy: 'no-referrer', url: 'u' });
	assert.equal(returns.has('r-old1'), false);
	assert.equal(returns.has('r-fresh1'), true);
	assert.equal(returns.has('r-new'), true);
});
