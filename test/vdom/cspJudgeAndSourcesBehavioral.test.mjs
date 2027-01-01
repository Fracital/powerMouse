import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadCspModules() {
	const outDir = join(
		tmpdir(),
		`stomp-csp-judge-sources-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const cspOut = join(outDir, 'csp.mjs');
	const sourcesOut = join(outDir, 'cspSources.mjs');
	const judgeOut = join(outDir, 'cspJudge.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: ['src/csp.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: cspOut,
		}),
		esbuild.build({
			entryPoints: ['src/cspSources.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: sourcesOut,
		}),
		esbuild.build({
			entryPoints: ['src/cspJudge.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: judgeOut,
		}),
	]);
	const [csp, cspSources, cspJudge] = await Promise.all([
		import(pathToFileURL(cspOut).href),
		import(pathToFileURL(sourcesOut).href),
		import(pathToFileURL(judgeOut).href),
	]);
	return {
		csp,
		cspSources,
		cspJudge,
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('parsePolicies splits commas, keeps first directive, and strips meta-only directives (E1141)', async () => {
	const { csp, cleanup } = await loadCspModules();
	try {
		const { parsePolicies } = csp;
		const header = parsePolicies(
			"Default-Src 'self'; default-src https:; frame-ancestors 'none', script-src 'unsafe-inline'",
			'enforce',
			'header',
		);
		assert.equal(header.length, 2);
		assert.deepEqual(header[0].directives.get('default-src'), ["'self'"]);
		assert.deepEqual(header[0].directives.get('frame-ancestors'), ["'none'"]);
		assert.deepEqual(header[1].directives.get('script-src'), [
			"'unsafe-inline'",
		]);

		const meta = parsePolicies(
			"default-src 'self'; frame-ancestors 'none'; report-uri /r; sandbox allow-scripts",
			'enforce',
			'meta',
		);
		assert.equal(meta.length, 1);
		assert.equal(meta[0].directives.has('frame-ancestors'), false);
		assert.equal(meta[0].directives.has('report-uri'), false);
		assert.equal(meta[0].directives.has('sandbox'), false);
		assert.deepEqual(meta[0].directives.get('default-src'), ["'self'"]);
	} finally {
		cleanup();
	}
});

test('cspSources matches self, upgrades, wildcards, paths, redirects, and ancestors (E1141/E1142)', async () => {
	const { cspSources, cleanup } = await loadCspModules();
	try {
		const { ancestorAllowed, sourceMatches, sourcesMatch } = cspSources;
		const httpSelf = new URL('http://example.com/app/');
		const httpsSelf = new URL('https://example.com/app/');

		// 'self' and http->https / http->wss / https->wss upgrades
		assert.equal(
			sourcesMatch(["'self'"], new URL('http://example.com/a'), httpSelf),
			true,
		);
		assert.equal(
			sourcesMatch(["'self'"], new URL('https://example.com/a'), httpSelf),
			true,
		);
		assert.equal(
			sourcesMatch(["'self'"], new URL('wss://example.com/ws'), httpSelf),
			true,
		);
		assert.equal(
			sourcesMatch(["'self'"], new URL('wss://example.com:443/ws'), httpsSelf),
			true,
		);
		assert.equal(
			sourcesMatch(["'self'"], new URL('https://other.com/a'), httpSelf),
			false,
		);

		// Wildcard host and '*' rejecting data:/blob:
		assert.equal(
			sourceMatches(
				'*.example.com',
				new URL('https://sub.example.com/x'),
				httpsSelf,
			),
			true,
		);
		assert.equal(
			sourceMatches(
				'*.example.com',
				new URL('https://example.com/x'),
				httpsSelf,
			),
			false,
		);
		assert.equal(
			sourceMatches('*', new URL('https://any.example/'), httpsSelf),
			true,
		);
		assert.equal(
			sourceMatches('*', new URL('data:text/plain,hi'), httpsSelf),
			false,
		);
		assert.equal(
			sourceMatches('*', new URL('blob:https://example.com/1'), httpsSelf),
			false,
		);

		// Directory prefix vs exact file path, ignored after redirect
		assert.equal(
			sourceMatches(
				'https://cdn.example.com/js/',
				new URL('https://cdn.example.com/js/app.js'),
				httpsSelf,
			),
			true,
		);
		assert.equal(
			sourceMatches(
				'https://cdn.example.com/js/app.js',
				new URL('https://cdn.example.com/js/other.js'),
				httpsSelf,
			),
			false,
		);
		assert.equal(
			sourceMatches(
				'https://cdn.example.com/js/app.js',
				new URL('https://cdn.example.com/js/other.js'),
				httpsSelf,
				true,
			),
			true,
		);

		// ancestorAllowed rejects opaque 'null' origin
		assert.equal(ancestorAllowed(["'self'"], 'null', httpsSelf), false);
		assert.equal(
			ancestorAllowed(["'self'"], 'https://example.com', httpsSelf),
			true,
		);
		assert.equal(
			ancestorAllowed(["'self'"], 'https://evil.example', httpsSelf),
			false,
		);
	} finally {
		cleanup();
	}
});

test('cspJudge enforces eval, hashes, unsafe-hashes, nonces, and strict-dynamic (E1141)', async () => {
	const { cspJudge, cleanup } = await loadCspModules();
	try {
		const { codeAllows, hostsApply, inlineAllowed } = cspJudge;
		const code = 'console.log(1)';
		const sha256 = createHash('sha256').update(code).digest('base64');
		const hashSource = `'sha256-${sha256}'`;

		// String eval and wasm-unsafe-eval
		assert.equal(codeAllows(["'self'"], 'script-src'), false);
		assert.equal(codeAllows(["'unsafe-eval'"], 'script-src'), true);
		assert.equal(
			codeAllows(["'wasm-unsafe-eval'"], 'script-src', { wasm: true }),
			true,
		);
		assert.equal(
			codeAllows(["'wasm-unsafe-eval'"], 'script-src', { wasm: false }),
			false,
		);

		// Inline hash for element vs attribute ('unsafe-hashes')
		assert.equal(
			codeAllows([hashSource], 'script-src-elem', { text: code }),
			true,
		);
		assert.equal(
			codeAllows([hashSource], 'script-src-attr', { text: code }),
			false,
		);
		assert.equal(
			codeAllows([hashSource, "'unsafe-hashes'"], 'script-src-attr', {
				text: code,
			}),
			true,
		);

		// strict-dynamic allows dynamic scripts, blocks parser scripts without nonce/hash
		const strict = ["'strict-dynamic'", "'nonce-abc'"];
		assert.equal(hostsApply(strict), false);
		assert.equal(
			inlineAllowed(["'unsafe-inline'", "'strict-dynamic'"], 'script-src-elem'),
			false,
		);
		assert.equal(inlineAllowed(["'unsafe-inline'"], 'script-src-elem'), true);
		assert.equal(
			codeAllows(strict, 'script-src-elem', {
				url: new URL('https://cdn.example/a.js'),
				parser: false,
			}),
			true,
		);
		assert.equal(
			codeAllows(strict, 'script-src-elem', {
				url: new URL('https://cdn.example/a.js'),
				parser: true,
			}),
			false,
		);
		assert.equal(
			codeAllows(strict, 'script-src-elem', {
				url: new URL('https://cdn.example/a.js'),
				parser: true,
				nonce: 'abc',
			}),
			true,
		);
	} finally {
		cleanup();
	}
});
