import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-ad-cspjudge-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export { matchAdSdkShim } from './src/server/adSdkShims.ts';
					export {
						codeAllows,
						hashMatches,
						hostsApply,
						inlineAllowed,
						integrityMatches,
					} from './src/cspJudge.ts';
					export { digest } from './src/sha.ts';
				`,
				resolveDir: process.cwd(),
				loader: 'ts',
			},
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: outFile,
			logLevel: 'silent',
		});
		const mod = await import(pathToFileURL(outFile).href);
		return { mod, dir };
	} catch (error) {
		fs.rmSync(dir, { recursive: true, force: true });
		throw error;
	}
}

test('adSdkShims matchAdSdkShim matches GPT, AdSense, APS, Prebid, and rejects unknown paths', async () => {
	const { mod, dir } = await loadModules();
	try {
		const gpt1 = mod.matchAdSdkShim(
			new URL('https://securepubads.g.doubleclick.net/tag/js/gpt.js'),
		);
		const gpt2 = mod.matchAdSdkShim(
			new URL(
				'https://securepubads.g.doubleclick.net/pagead/managed/js/gpt/m1/pubads.js',
			),
		);
		const gpt3 = mod.matchAdSdkShim(
			new URL('https://www.googletagservices.com/tag/js/gpt.js'),
		);
		assert.ok(gpt1 instanceof Uint8Array && gpt1.byteLength > 0);
		assert.equal(gpt2, gpt1);
		assert.equal(gpt3, gpt1);

		assert.ok(
			mod.matchAdSdkShim(
				new URL(
					'https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js',
				),
			) instanceof Uint8Array,
		);
		assert.ok(
			mod.matchAdSdkShim(
				new URL('https://c.amazon-adsystem.com/aax2/apstag.js'),
			) instanceof Uint8Array,
		);
		assert.ok(
			mod.matchAdSdkShim(new URL('https://cdn.prebid.org/prebid.js')) instanceof
				Uint8Array,
		);

		assert.equal(
			mod.matchAdSdkShim(
				new URL('https://securepubads.g.doubleclick.net/other.js'),
			),
			null,
		);
		assert.equal(
			mod.matchAdSdkShim(new URL('https://cdn.example/app.js')),
			null,
		);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('cspJudge enforces inlineAllowed, hostsApply, codeAllows, hashMatches, and integrityMatches', async () => {
	const { mod, dir } = await loadModules();
	try {
		assert.equal(
			mod.inlineAllowed(["'unsafe-inline'"], 'script-src-elem'),
			true,
		);
		assert.equal(
			mod.inlineAllowed(["'unsafe-inline'", "'nonce-abc'"], 'script-src-elem'),
			false,
		);
		assert.equal(
			mod.inlineAllowed(
				["'unsafe-inline'", "'strict-dynamic'"],
				'script-src-elem',
			),
			false,
		);
		assert.equal(
			mod.inlineAllowed(
				["'unsafe-inline'", "'strict-dynamic'"],
				'style-src-elem',
			),
			true,
		);

		assert.equal(mod.hostsApply(["'self'", 'https://cdn.example']), true);
		assert.equal(mod.hostsApply(["'nonce-abc'"]), false);
		assert.equal(mod.hostsApply(["'strict-dynamic'"]), false);

		assert.equal(mod.codeAllows(["'unsafe-eval'"], 'script-src'), true);
		assert.equal(
			mod.codeAllows(["'wasm-unsafe-eval'"], 'script-src', { wasm: true }),
			true,
		);
		assert.equal(
			mod.codeAllows(["'wasm-unsafe-eval'"], 'script-src', { wasm: false }),
			false,
		);

		const inlineText = 'console.log(1)';
		const sha = mod.digest('sha256', inlineText);
		const hashSource = `'sha256-${sha}'`;
		assert.equal(mod.hashMatches([hashSource], inlineText), true);
		assert.equal(mod.hashMatches([hashSource], 'console.log(2)'), false);
		assert.equal(
			mod.codeAllows([hashSource], 'script-src-elem', { text: inlineText }),
			true,
		);
		assert.equal(
			mod.codeAllows([hashSource], 'script-src-attr', { text: inlineText }),
			false,
		);
		assert.equal(
			mod.codeAllows([hashSource, "'unsafe-hashes'"], 'script-src-attr', {
				text: inlineText,
			}),
			true,
		);

		assert.equal(
			mod.codeAllows(["'strict-dynamic'", "'nonce-xyz'"], 'script-src-elem', {
				url: new URL('https://any.example/a.js'),
				parser: false,
			}),
			true,
		);
		assert.equal(
			mod.codeAllows(["'strict-dynamic'", "'nonce-xyz'"], 'script-src-elem', {
				url: new URL('https://any.example/a.js'),
				parser: true,
				nonce: 'wrong',
			}),
			false,
		);
		assert.equal(
			mod.integrityMatches(
				[hashSource],
				`sha256-${sha.replaceAll('+', '-').replaceAll('/', '_')}?opt=1`,
			),
			true,
		);
		assert.equal(mod.integrityMatches([hashSource], 'sha256-wrong=='), false);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
