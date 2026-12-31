import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadContentPolicies() {
	const outDir = join(
		tmpdir(),
		`stomp-content-policies-meta-embed-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'contentPolicies.mjs');
	await esbuild.build({
		entryPoints: ['src/server/contentPolicies.ts'],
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

test('server contentPolicies: metaPolicies, embeddingVerdict, and refusesAncestors', async () => {
	const { mod, cleanup } = await loadContentPolicies();
	try {
		// metaPolicies parses head only and decodes numeric/named entities
		const markup = `
			<html><head>
				<meta http-equiv="Content-Security-Policy" content="script-src &#39;self&#39; &#x27;none&#x27;">
			</head><body>
				<meta http-equiv="Content-Security-Policy" content="img-src 'none'">
			</body></html>
		`;
		const metas = mod.metaPolicies(markup);
		assert.equal(metas.length, 1);
		assert.equal(metas[0].source, 'meta');
		assert.equal(metas[0].disposition, 'enforce');
		assert.deepEqual(metas[0].directives.get('script-src'), [
			"'self'",
			"'none'",
		]);
		assert.deepEqual(mod.metaPolicies('<p>no policy</p>'), []);

		// embeddingVerdict: Allow-CSP-From *, parent match, accept stricter, refuse weaker
		assert.equal(
			mod.embeddingVerdict(
				new Headers({ 'allow-csp-from': '*' }),
				"script-src 'none'",
				'https://parent.example',
			),
			'apply',
		);
		assert.equal(
			mod.embeddingVerdict(
				new Headers({ 'allow-csp-from': 'https://parent.example' }),
				"script-src 'none'",
				'https://parent.example',
			),
			'apply',
		);
		assert.equal(
			mod.embeddingVerdict(
				new Headers({ 'content-security-policy': "script-src 'none'" }),
				"script-src 'self'",
				'https://parent.example',
			),
			'accept',
		);
		assert.equal(
			mod.embeddingVerdict(
				new Headers({ 'content-security-policy': "script-src 'self' https:" }),
				"script-src 'self'",
				'https://parent.example',
			),
			'refuse',
		);

		// refusesAncestors: frame-ancestors overrides X-Frame-Options
		const url = new URL('https://child.example/frame');
		assert.equal(
			mod.refusesAncestors(
				new Headers({
					'content-security-policy':
						"frame-ancestors 'self' https://parent.example",
					'x-frame-options': 'DENY',
				}),
				url,
				['https://parent.example'],
			),
			false,
		);
		assert.equal(
			mod.refusesAncestors(
				new Headers({
					'content-security-policy': "frame-ancestors 'self'",
				}),
				url,
				['https://evil.example'],
			),
			true,
		);
		// X-Frame-Options fallback: DENY, SAMEORIGIN, conflicting multi-value
		assert.equal(
			mod.refusesAncestors(new Headers({ 'x-frame-options': 'DENY' }), url, [
				'https://child.example',
			]),
			true,
		);
		assert.equal(
			mod.refusesAncestors(
				new Headers({ 'x-frame-options': 'SAMEORIGIN' }),
				url,
				['https://child.example'],
			),
			false,
		);
		assert.equal(
			mod.refusesAncestors(
				new Headers({ 'x-frame-options': 'SAMEORIGIN' }),
				url,
				['https://other.example'],
			),
			true,
		);
		assert.equal(
			mod.refusesAncestors(
				new Headers({ 'x-frame-options': 'SAMEORIGIN, DENY' }),
				url,
				['https://child.example'],
			),
			true,
		);
	} finally {
		cleanup();
	}
});
