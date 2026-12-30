import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadModules() {
	const dir = mkdtempSync(join(tmpdir(), 'stomp-server-parity-'));
	const out = join(dir, 'bundle.mjs');
	const cwd = process.cwd();
	await build({
		stdin: {
			contents: `
export { mayKeep, freshnessLifetime } from ${JSON.stringify(join(cwd, 'src/server/cache.ts'))};
export { preflightAllows, preflightCached } from ${JSON.stringify(join(cwd, 'src/server/cors.ts'))};
`,
			resolveDir: cwd,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
	});
	const mod = await import(pathToFileURL(out).href);
	return {
		mod,
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	};
}

test('mayKeep rejects Vary list containing * member', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const base = {
			method: 'GET',
			requestHeaders: new Headers(),
			status: 200,
		};
		assert.equal(
			mod.mayKeep({
				...base,
				responseHeaders: new Headers({
					'cache-control': 'max-age=60',
					vary: '*',
				}),
			}),
			false,
		);
		assert.equal(
			mod.mayKeep({
				...base,
				responseHeaders: new Headers({
					'cache-control': 'max-age=60',
					vary: 'Accept-Encoding, *',
				}),
			}),
			false,
		);
		assert.equal(
			mod.mayKeep({
				...base,
				responseHeaders: new Headers({
					'cache-control': 'max-age=60',
					vary: '*, Accept-Language',
				}),
			}),
			false,
		);
		assert.equal(
			mod.mayKeep({
				...base,
				responseHeaders: new Headers({
					'cache-control': 'max-age=60',
					vary: 'Accept-Encoding',
				}),
			}),
			true,
		);
	} finally {
		cleanup();
	}
});

test('freshnessLifetime respects epoch Date header instead of falling back to at', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const headers = new Headers({
			date: 'Thu, 01 Jan 1970 00:00:00 GMT',
			expires: 'Thu, 01 Jan 1970 00:01:00 GMT',
		});
		const life = mod.freshnessLifetime(headers, 200, Date.now());
		assert.equal(life, 60);
	} finally {
		cleanup();
	}
});

test('preflightAllows falls back to default max-age on non-digit Access-Control-Max-Age', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const origin = 'https://app.example';
		const makeHeaders = (maxAge) =>
			new Headers({
				'access-control-allow-origin': origin,
				'access-control-allow-methods': 'DELETE',
				'access-control-max-age': maxAge,
			});

		for (const bad of ['-1', '0x10', '1.5', '1e2']) {
			const url = `https://api.example/bad-${bad}`;
			const allowed = mod.preflightAllows(
				{ status: 204, headers: makeHeaders(bad) },
				origin,
				url,
				false,
				'DELETE',
				[],
			);
			assert.equal(allowed, true);
			assert.equal(
				mod.preflightCached(origin, url, false, 'DELETE', []),
				true,
				`expected ${bad} to fall back to default max-age (5s) and be cached`,
			);
		}

		const zeroUrl = 'https://api.example/zero';
		assert.equal(
			mod.preflightAllows(
				{ status: 204, headers: makeHeaders('0') },
				origin,
				zeroUrl,
				false,
				'DELETE',
				[],
			),
			true,
		);
		assert.equal(
			mod.preflightCached(origin, zeroUrl, false, 'DELETE', []),
			false,
			'expected valid max-age 0 not to cache preflight',
		);
	} finally {
		cleanup();
	}
});
