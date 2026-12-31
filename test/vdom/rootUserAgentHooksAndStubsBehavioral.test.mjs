import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const outDir = join(
		tmpdir(),
		`stomp-root-uah-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outUa = join(outDir, 'userAgent.mjs');
	const outHooks = join(outDir, 'hooks.mjs');
	const outSiv = join(outDir, 'sivCodecStub.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: ['src/userAgent.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outUa,
		}),
		esbuild.build({
			entryPoints: ['src/hooks.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outHooks,
		}),
		esbuild.build({
			entryPoints: ['src/sivCodecStub.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outSiv,
		}),
	]);
	const [ua, hooks, siv] = await Promise.all([
		import(pathToFileURL(outUa).href),
		import(pathToFileURL(outHooks).href),
		import(pathToFileURL(outSiv).href),
	]);
	return {
		ua,
		hooks,
		siv,
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('root userAgent, hooks, and sivCodecStub/cryptoStub behavioral', async () => {
	const { ua, hooks, siv, cleanup } = await loadModules();
	const prevFetch = globalThis.fetch;
	try {
		// userAgent
		assert.equal(
			ua.normalizeHeadlessUA('Mozilla/5.0 HeadlessChrome/158.0.0.0'),
			'Mozilla/5.0 Chrome/158.0.0.0',
		);
		assert.equal(
			ua.normalizeHeadlessUA('Mozilla/5.0 Chrome/158.0.0.0'),
			'Mozilla/5.0 Chrome/158.0.0.0',
		);
		assert.equal(ua.normalizeHeadlessBrand('HeadlessChrome'), 'Google Chrome');
		assert.equal(ua.normalizeHeadlessBrand('Chromium'), 'Chromium');

		assert.throws(
			() => ua.userAgentIdentity('Mozilla/5.0 Firefox/140.0'),
			TypeError,
		);
		const desktop = ua.userAgentIdentity(
			'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/158.1.2.3 Safari/537.36',
		);
		assert.equal(desktop.major, '158');
		assert.equal(desktop.fullVersion, '158.1.2.3');
		assert.equal(desktop.mobile, false);
		assert.equal(desktop.uaPlatform, 'Linux');
		assert.deepEqual(desktop.formFactors, ['Desktop']);

		const mobile = ua.userAgentIdentity(
			'Mozilla/5.0 (Linux; Android 14) Chrome/159.0.0.0 Mobile Safari/537.36',
		);
		assert.equal(mobile.mobile, true);
		assert.equal(mobile.uaPlatform, 'Android');
		assert.equal(mobile.platform, 'Linux armv8l');
		assert.deepEqual(mobile.formFactors, ['Mobile']);

		// hooks: validateHooks
		hooks.validateHooks(undefined);
		hooks.validateHooks({
			init: { pre: { source: '1' }, post: { url: '/p.js' } },
			workers: true,
		});
		assert.throws(() => hooks.validateHooks(null), TypeError);
		assert.throws(() => hooks.validateHooks({ bad: 1 }), TypeError);
		assert.throws(() => hooks.validateHooks({ workers: 'yes' }), TypeError);
		assert.throws(() => hooks.validateHooks({ init: null }), TypeError);
		assert.throws(
			() => hooks.validateHooks({ init: { other: { source: '' } } }),
			TypeError,
		);
		assert.throws(
			() =>
				hooks.validateHooks({
					init: { pre: { source: 'a', url: 'b' } },
				}),
			TypeError,
		);

		// hooks: resolveHooks with inline source, successful fetch, and failed fetch
		globalThis.fetch = async (url) => {
			if (String(url).endsWith('/ok.js')) {
				return new Response('console.log("ok")', { status: 200 });
			}
			return new Response('', { status: 404, statusText: 'Not Found' });
		};
		const empty = await hooks.resolveHooks(undefined, 'https://host.test/');
		assert.deepEqual(empty, { hooks: undefined, errors: [] });

		const okRes = await hooks.resolveHooks(
			{
				init: { pre: { source: 'window.a=1' }, post: { url: '/ok.js' } },
				workers: true,
			},
			'https://host.test/app/',
		);
		assert.deepEqual(okRes.errors, []);
		assert.equal(okRes.hooks?.pre, 'window.a=1');
		assert.equal(okRes.hooks?.post, 'console.log("ok")');
		assert.equal(okRes.hooks?.workers, true);

		const failRes = await hooks.resolveHooks(
			{ init: { post: { url: '/missing.js' } } },
			'https://host.test/',
		);
		assert.equal(failRes.hooks, undefined);
		assert.equal(failRes.errors.length, 1);
		assert.equal(failRes.errors[0].phase, 'url');
		assert.match(failRes.errors[0].message, /404 Not Found/);

		// sivCodecStub + cryptoStub throw when constructed
		assert.throws(() => new siv.SIVCodec('key'), Error);
	} finally {
		globalThis.fetch = prevFetch;
		cleanup();
	}
});
