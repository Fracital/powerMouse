import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const built = await esbuild.build({
		entryPoints: [entryPoint],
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

test('cspSources matches schemes, hosts, wildcards, ports, paths, redirects, and ancestors', async () => {
	const { sourceMatches, ancestorAllowed, hopRefusals } =
		await loadModule('src/cspSources.ts');
	const self = new URL('http://example.com/app/index.html');
	const httpsSelf = new URL('https://example.com/app/index.html');

	// 'self' upgrades http->https/ws/wss and rejects opaque origin.
	assert.equal(
		sourceMatches("'self'", new URL('http://example.com/a'), self),
		true,
	);
	assert.equal(
		sourceMatches("'self'", new URL('https://example.com/a'), self),
		true,
	);
	assert.equal(
		sourceMatches("'self'", new URL('ws://example.com/s'), self),
		true,
	);
	assert.equal(
		sourceMatches("'self'", new URL('wss://example.com/s'), self),
		true,
	);
	assert.equal(
		sourceMatches("'self'", new URL('ws://example.com/s'), httpsSelf),
		false,
	);
	assert.equal(
		sourceMatches(
			"'self'",
			new URL('https://example.com/a'),
			new URL('data:text/html,x'),
		),
		false,
	);

	// Wildcards, plain host fast path, port 80->443 upgrade, and paths (ignored after redirect).
	assert.equal(
		sourceMatches(
			'*.example.com',
			new URL('https://a.example.com/x'),
			httpsSelf,
		),
		true,
	);
	assert.equal(
		sourceMatches('*.example.com', new URL('https://example.com/x'), httpsSelf),
		false,
	);
	assert.equal(
		sourceMatches(
			'cdn.example.com',
			new URL('https://cdn.example.com/a.js'),
			httpsSelf,
		),
		true,
	);
	assert.equal(
		sourceMatches(
			'http://cdn.example.com:80',
			new URL('https://cdn.example.com/a.js'),
			httpsSelf,
		),
		true,
	);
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
			'https://cdn.example.com/js/',
			new URL('https://cdn.example.com/css/app.css'),
			httpsSelf,
		),
		false,
	);
	assert.equal(
		sourceMatches(
			'https://cdn.example.com/js/',
			new URL('https://cdn.example.com/other.js'),
			httpsSelf,
			true,
		),
		true,
	);

	// '*' allows network schemes and blocks data:.
	assert.equal(
		sourceMatches('*', new URL('https://other.test/a'), httpsSelf),
		true,
	);
	assert.equal(
		sourceMatches('*', new URL('data:text/plain,hi'), httpsSelf),
		false,
	);

	// ancestorAllowed rejects opaque 'null'.
	assert.equal(ancestorAllowed(["'self'"], 'null', httpsSelf), false);
	assert.equal(
		ancestorAllowed(["'self'"], 'https://example.com', httpsSelf),
		true,
	);
	assert.equal(
		ancestorAllowed(["'self'"], 'https://evil.test', httpsSelf),
		false,
	);

	// hopRefusals returns only matching-directive policies violated by the target URL.
	const refused = hopRefusals(
		[
			['form-action', ["'self'"], true, 'https://example.com/'],
			['connect-src', ["'self'"], true, 'https://example.com/'],
		],
		'form-action',
		new URL('https://other.test/submit'),
	);
	assert.equal(refused.length, 1);
	assert.equal(refused[0][0], 'form-action');
});

test('cspJudge evaluates unsafe-eval, wasm-unsafe-eval, strict-dynamic, nonces, hashes, and integrity', async () => {
	const { createHash } = await import('node:crypto');
	const {
		inlineAllowed,
		hostsApply,
		codeAllows,
		hashMatches,
		integrityMatches,
	} = await loadModule('src/cspJudge.ts');

	const self = new URL('https://example.com/');
	const text = 'console.log(1)';
	const sha256 = createHash('sha256').update(text).digest('base64');
	const hashSource = `'sha256-${sha256}'`;

	// inlineAllowed and hostsApply.
	assert.equal(inlineAllowed(["'unsafe-inline'"], 'script-src-elem'), true);
	assert.equal(
		inlineAllowed(["'unsafe-inline'", "'nonce-abc'"], 'script-src-elem'),
		false,
	);
	assert.equal(
		inlineAllowed(["'unsafe-inline'", "'strict-dynamic'"], 'script-src-elem'),
		false,
	);
	assert.equal(
		inlineAllowed(["'unsafe-inline'", "'strict-dynamic'"], 'style-src-elem'),
		true,
	);
	assert.equal(hostsApply(["'self'", 'https://cdn.test']), true);
	assert.equal(hostsApply(["'nonce-abc'"]), false);
	assert.equal(hostsApply(["'strict-dynamic'"]), false);

	// eval / wasm-unsafe-eval.
	assert.equal(codeAllows(["'unsafe-eval'"], 'script-src'), true);
	assert.equal(codeAllows(["'wasm-unsafe-eval'"], 'script-src'), false);
	assert.equal(
		codeAllows(["'wasm-unsafe-eval'"], 'script-src', { wasm: true }),
		true,
	);

	// strict-dynamic propagates to DOM-inserted scripts only, parser scripts require nonce/hash/integrity.
	assert.equal(
		codeAllows(["'strict-dynamic'", "'nonce-abc'"], 'script-src-elem', {
			url: new URL('https://evil.test/x.js'),
			parser: false,
			self,
		}),
		true,
	);
	assert.equal(
		codeAllows(["'strict-dynamic'", "'nonce-abc'"], 'script-src-elem', {
			url: new URL('https://evil.test/x.js'),
			parser: true,
			self,
		}),
		false,
	);
	assert.equal(
		codeAllows(["'strict-dynamic'", "'nonce-abc'"], 'script-src-elem', {
			url: new URL('https://evil.test/x.js'),
			parser: true,
			nonce: 'abc',
			self,
		}),
		true,
	);

	// Hashes on elements vs attributes ('unsafe-hashes').
	assert.equal(hashMatches([hashSource], text), true);
	assert.equal(
		codeAllows([hashSource], 'script-src-elem', { text, self }),
		true,
	);
	assert.equal(
		codeAllows([hashSource], 'script-src-attr', { text, self }),
		false,
	);
	assert.equal(
		codeAllows([hashSource, "'unsafe-hashes'"], 'script-src-attr', {
			text,
			self,
		}),
		true,
	);

	// Integrity matching.
	assert.equal(integrityMatches([hashSource], `sha256-${sha256}`), true);
	assert.equal(integrityMatches([hashSource], 'sha256-invalid'), false);
});
