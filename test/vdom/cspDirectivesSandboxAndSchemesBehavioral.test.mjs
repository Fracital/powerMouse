import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadCsp() {
	const outDir = join(
		tmpdir(),
		`stomp-csp-directives-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'csp.mjs');
	await esbuild.build({
		entryPoints: ['src/csp.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('csp parsePolicies and governing follow CSP3 fallback and strict-dynamic rules (E928)', async () => {
	const { mod, cleanup } = await loadCsp();
	try {
		const { parsePolicies, governing } = mod;

		const policies = parsePolicies(
			"default-src 'self'; script-src 'self' https://cdn.example.com, img-src data:",
			'enforce',
			'header',
		);
		assert.equal(policies.length, 2);

		assert.deepEqual(governing(policies[0], 'script-src'), {
			name: 'script-src',
			sources: ["'self'", 'https://cdn.example.com'],
		});
		assert.deepEqual(governing(policies[0], 'img-src'), {
			name: 'default-src',
			sources: ["'self'"],
		});
		assert.deepEqual(governing(policies[0], 'style-src-elem'), {
			name: 'default-src',
			sources: ["'self'"],
		});
		assert.equal(governing(policies[1], 'script-src'), null);
		assert.deepEqual(governing(policies[1], 'img-src'), {
			name: 'img-src',
			sources: ['data:'],
		});

		// Meta policies ignore frame-ancestors, report-uri, and sandbox
		const meta = parsePolicies(
			"sandbox allow-scripts; report-uri /r; frame-ancestors 'none'; img-src 'none'",
			'enforce',
			'meta',
		);
		assert.equal(meta.length, 1);
		assert.equal(meta[0].directives.has('sandbox'), false);
		assert.equal(meta[0].directives.has('report-uri'), false);
		assert.equal(meta[0].directives.has('frame-ancestors'), false);
		assert.equal(meta[0].directives.has('img-src'), true);

		// worker-src ignores lists carrying 'strict-dynamic'
		const strict = parsePolicies(
			"script-src 'strict-dynamic' 'nonce-abc'",
			'enforce',
			'header',
		);
		assert.equal(governing(strict[0], 'worker-src'), null);
	} finally {
		cleanup();
	}
});

test('csp trustedTypesRequired, enforcesCode, policyNonce, sandboxTokens, realSandbox, and scheme helpers (E929/E930)', async () => {
	const { mod, cleanup } = await loadCsp();
	try {
		const {
			parsePolicies,
			trustedTypesRequired,
			enforcesCode,
			policyNonce,
			sandboxTokens,
			realSandbox,
			isLocalScheme,
			isNetworkScheme,
		} = mod;

		const reportTt = parsePolicies(
			"require-trusted-types-for 'script'",
			'report',
			'header',
		);
		assert.equal(trustedTypesRequired(reportTt), 'report');

		const enforceTt = parsePolicies(
			"require-trusted-types-for 'script'",
			'enforce',
			'header',
		);
		assert.equal(trustedTypesRequired([...reportTt, ...enforceTt]), 'enforce');

		const scriptPol = parsePolicies("script-src 'self'", 'enforce', 'header');
		assert.equal(enforcesCode(scriptPol), true);
		const imgOnlyPol = parsePolicies('img-src data:', 'enforce', 'header');
		assert.equal(enforcesCode(imgOnlyPol), false);

		const nonce = policyNonce();
		assert.equal(nonce.length, 24);
		assert.match(nonce, /^[A-Za-z0-9_-]{24}$/);

		// sandboxTokens & realSandbox
		assert.deepEqual(
			[...sandboxTokens('ALLOW-FORMS allow-top-navigation allow-popups')],
			['allow-forms', 'allow-top-navigation', 'allow-popups'],
		);
		assert.equal(
			realSandbox('allow-forms allow-top-navigation'),
			'allow-forms allow-same-origin allow-scripts',
		);
		assert.equal(realSandbox(''), 'allow-same-origin allow-scripts');

		// isLocalScheme & isNetworkScheme
		assert.equal(isLocalScheme('data:'), true);
		assert.equal(isLocalScheme('BLOB:'), true);
		assert.equal(isLocalScheme('filesystem:'), true);
		assert.equal(isLocalScheme('mediastream:'), true);
		assert.equal(isLocalScheme('https:'), false);

		assert.equal(isNetworkScheme('http:'), true);
		assert.equal(isNetworkScheme('https:'), true);
		assert.equal(isNetworkScheme('ws:'), true);
		assert.equal(isNetworkScheme('WSS:'), true);
		assert.equal(isNetworkScheme('data:'), false);
	} finally {
		cleanup();
	}
});
