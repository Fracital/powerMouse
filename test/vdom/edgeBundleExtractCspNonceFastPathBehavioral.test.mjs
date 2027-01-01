import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import esbuild from 'esbuild';

test('extractCspScriptNonce skips policy splitting when CSP header has no nonce and preserves precedence', () => {
	const src = readFileSync('src/server/edgeBundle.ts', 'utf8');
	assert.match(
		src,
		/if \(!v\.includes\("'"\) \|\| !CSP_NONCE_RE\.test\(v\)\) continue;/,
	);

	const reMatch = src.match(/const CSP_NONCE_RE = ([^;]+);/);
	assert.ok(reMatch, 'expected CSP_NONCE_RE');
	const fnMatch = src.match(
		/function extractCspScriptNonce\([\s\S]*?(?=\nexport function injectSwSsrHydrationBootstrap\()/,
	);
	assert.ok(fnMatch, 'expected extractCspScriptNonce');

	const compiled = esbuild.transformSync(
		`const CSP_NONCE_RE = ${reMatch[1]};\n${fnMatch[0]}`,
		{ loader: 'ts' },
	).code;
	const extractCspScriptNonce = new Function(
		`${compiled}\nreturn extractCspScriptNonce;`,
	)();

	// No headers / non-CSP / nonce-less CSP headers return null.
	assert.equal(extractCspScriptNonce(undefined), null);
	assert.equal(extractCspScriptNonce([]), null);
	assert.equal(
		extractCspScriptNonce([
			['Content-Type', 'text/html'],
			[
				'Content-Security-Policy',
				"default-src 'self'; script-src 'unsafe-inline'",
			],
		]),
		null,
	);
	assert.equal(
		extractCspScriptNonce([
			['content-security-policy', 'default-src *; script-src https:'],
		]),
		null,
	);

	// Precedence: script-src-elem > script-src > default-src.
	assert.equal(
		extractCspScriptNonce([
			[
				'Content-Security-Policy',
				"default-src 'nonce-def'; script-src 'nonce-scr'; script-src-elem 'nonce-elem'",
			],
		]),
		'elem',
	);
	assert.equal(
		extractCspScriptNonce([
			[
				'content-security-policy',
				"default-src 'nonce-def'; script-src 'nonce-scr'",
			],
		]),
		'scr',
	);
	assert.equal(
		extractCspScriptNonce([
			['Content-Security-Policy', "default-src 'nonce-def'"],
		]),
		'def',
	);

	// Multiple comma-separated policies: skips nonce-less first policy, returns second.
	assert.equal(
		extractCspScriptNonce([
			[
				'Content-Security-Policy',
				"default-src 'self', script-src 'NONCE-abc123'",
			],
		]),
		'abc123',
	);
});
