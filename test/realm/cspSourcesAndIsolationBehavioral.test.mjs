import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../..');

function loadTs(relPath) {
	const result = esbuild.buildSync({
		entryPoints: [path.join(root, relPath)],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', result.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

test('cspSources matches self, ws upgrades, wildcards, schemes, and frame-ancestors', () => {
	const { ancestorAllowed, sourceMatches } = loadTs('src/cspSources.ts');
	const self = new URL('https://example.test/app/page');

	assert.equal(
		sourceMatches("'self'", new URL('https://example.test/x'), self),
		true,
	);
	assert.equal(
		sourceMatches("'self'", new URL('wss://example.test/ws'), self),
		true,
	);
	assert.equal(
		sourceMatches("'self'", new URL('http://example.test/x'), self),
		false,
	);
	assert.equal(sourceMatches('*', new URL('https://other.test/a'), self), true);
	assert.equal(sourceMatches('*', new URL('data:text/plain,hi'), self), false);
	assert.equal(
		sourceMatches('https:', new URL('wss://other.test/'), self),
		true,
	);
	assert.equal(
		sourceMatches('http:', new URL('https://other.test/'), self),
		true,
	);
	assert.equal(
		sourceMatches('*.example.test', new URL('https://sub.example.test/'), self),
		true,
	);
	assert.equal(
		sourceMatches("'nonce-abc'", new URL('https://example.test/'), self),
		false,
	);

	assert.equal(ancestorAllowed(["'self'"], 'https://example.test', self), true);
	assert.equal(ancestorAllowed(["'self'"], 'null', self), false);
	assert.equal(
		ancestorAllowed(['https://parent.test'], 'https://parent.test', self),
		true,
	);
	assert.equal(
		ancestorAllowed(['https://parent.test'], 'https://evil.test', self),
		false,
	);
});

test('isolation evaluates COEP, COOP, DIP, and engine-conditional byEngine', async () => {
	const {
		CHROMIUM,
		byEngine,
		documentIsolates,
		embedderPolicy,
		openerSameOrigin,
	} = loadTs('src/isolation.ts');

	assert.equal(embedderPolicy('require-corp'), 'require-corp');
	assert.equal(embedderPolicy('require-corp; report-to="x"'), 'require-corp');
	assert.equal(embedderPolicy('credentialless', CHROMIUM), 'credentialless');
	assert.equal(
		embedderPolicy('credentialless', { ...CHROMIUM, credentialless: false }),
		'unsafe-none',
	);
	assert.equal(embedderPolicy('"require-corp"'), 'unsafe-none');
	assert.equal(embedderPolicy('Require-Corp'), 'unsafe-none');

	assert.equal(openerSameOrigin('same-origin'), true);
	assert.equal(openerSameOrigin('same-origin; report-to="x"'), true);
	assert.equal(openerSameOrigin('same-origin-allow-popups'), false);
	assert.equal(openerSameOrigin(null), false);

	assert.equal(documentIsolates('isolate-and-require-corp'), true);
	assert.equal(documentIsolates('isolate-and-credentialless'), true);
	assert.equal(
		documentIsolates('isolate-and-require-corp', { ...CHROMIUM, dip: false }),
		false,
	);
	assert.equal(documentIsolates('none'), false);

	let asked = 0;
	const constant = await byEngine(
		async () => {
			asked++;
			return CHROMIUM;
		},
		() => 'always',
	);
	assert.equal(constant, 'always');
	assert.equal(asked, 0);

	const varied = await byEngine(
		async () => {
			asked++;
			return { ...CHROMIUM, credentialless: false };
		},
		(e) => e.credentialless,
	);
	assert.equal(varied, false);
	assert.equal(asked, 1);
});
