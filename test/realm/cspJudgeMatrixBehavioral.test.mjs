import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return await import(url);
}

test('cspJudge evaluates inlineAllowed, hostsApply, and codeAllows across CSP3 rules', async () => {
	const { codeAllows, inlineAllowed, hostsApply } =
		await loadModule('src/cspJudge.ts');

	// inlineAllowed disables 'unsafe-inline' when a nonce, hash, or 'strict-dynamic' (script) is present.
	assert.equal(inlineAllowed(["'unsafe-inline'"], 'script-src-elem'), true);
	assert.equal(
		inlineAllowed(["'unsafe-inline'", "'nonce-abc'"], 'script-src-elem'),
		false,
	);
	assert.equal(
		inlineAllowed(["'unsafe-inline'", "'sha256-xyz'"], 'style-src-elem'),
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

	// hostsApply returns false whenever element-level tokens govern the load.
	assert.equal(hostsApply(["'self'", 'https://cdn.example']), true);
	assert.equal(hostsApply(["'nonce-abc'"]), false);
	assert.equal(hostsApply(["'sha384-abc'"]), false);
	assert.equal(hostsApply(["'strict-dynamic'"]), false);

	// Eval and WebAssembly rules.
	assert.equal(codeAllows(["'self'"], 'script-src'), false);
	assert.equal(codeAllows(["'unsafe-eval'"], 'script-src'), true);
	assert.equal(
		codeAllows(["'wasm-unsafe-eval'"], 'script-src', { wasm: false }),
		false,
	);
	assert.equal(
		codeAllows(["'wasm-unsafe-eval'"], 'script-src', { wasm: true }),
		true,
	);

	// Inline sha256 hash match and 'unsafe-hashes' requirement for attributes.
	const snippet = 'console.log(1)';
	const sha = createHash('sha256').update(snippet).digest('base64');
	assert.equal(
		codeAllows([`'sha256-${sha}'`], 'script-src-elem', { text: snippet }),
		true,
	);
	assert.equal(
		codeAllows([`'sha256-${sha}'`], 'script-src-attr', { text: snippet }),
		false,
	);
	assert.equal(
		codeAllows([`'sha256-${sha}'`, "'unsafe-hashes'"], 'script-src-attr', {
			text: snippet,
		}),
		true,
	);

	// 'strict-dynamic' allows DOM-inserted scripts and requires nonce/hash for parser scripts.
	const extUrl = new URL('https://other.example/app.js');
	assert.equal(
		codeAllows(["'strict-dynamic'", "'nonce-ok'"], 'script-src-elem', {
			url: extUrl,
			parser: false,
		}),
		true,
	);
	assert.equal(
		codeAllows(["'strict-dynamic'", "'nonce-ok'"], 'script-src-elem', {
			url: extUrl,
			parser: true,
		}),
		false,
	);
	assert.equal(
		codeAllows(["'strict-dynamic'", "'nonce-ok'"], 'script-src-elem', {
			url: extUrl,
			parser: true,
			nonce: 'ok',
		}),
		true,
	);
});
