import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadErrorPage() {
	const outDir = join(
		tmpdir(),
		`stomp-error-page-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'errorPage.mjs');
	await esbuild.build({
		entryPoints: ['src/server/errorPage.ts'],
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

test('server errorPage: hostErrorPage handles unconfigured, cross-origin, failing, and injected responses', async () => {
	const prevLocation = globalThis.location;
	const prevFetch = globalThis.fetch;
	globalThis.location = new URL('https://proxy.test/sw.js');
	const { mod, cleanup } = await loadErrorPage();
	try {
		const info = {
			status: 502,
			kind: 'network',
			message: 'Bad </script> gateway',
			url: 'https://target.example/page',
		};

		// No errorPage configured
		assert.equal(await mod.hostErrorPage({}, info), null);

		// Cross-origin errorPage skipped without fetching
		let fetched = 0;
		globalThis.fetch = async () => {
			fetched++;
			return new Response('nope', { status: 404 });
		};
		assert.equal(
			await mod.hostErrorPage(
				{ errorPage: 'https://evil.test/err.html' },
				info,
			),
			null,
		);
		assert.equal(fetched, 0);

		// Non-ok response returns null and cancels body
		let cancelled = false;
		globalThis.fetch = async () =>
			new Response(
				new ReadableStream({
					cancel() {
						cancelled = true;
					},
				}),
				{ status: 500 },
			);
		assert.equal(
			await mod.hostErrorPage({ errorPage: '/err.html' }, info),
			null,
		);
		assert.equal(cancelled, true);

		// Throwing fetch returns null
		globalThis.fetch = async () => {
			throw new Error('offline');
		};
		assert.equal(
			await mod.hostErrorPage({ errorPage: '/err.html' }, info),
			null,
		);

		// HTML with <head> injects script after <head> under custom name
		globalThis.fetch = async () =>
			new Response(
				'<!doctype html><html><head><title>Err</title></head></html>',
				{
					status: 200,
				},
			);
		const res = await mod.hostErrorPage(
			{ errorPage: '/err.html', names: { error: 'customErr' } },
			info,
		);
		assert.ok(res);
		assert.equal(res.status, 502);
		const body = await res.text();
		const headEnd = body.indexOf('<head>') + '<head>'.length;
		assert.equal(body.slice(headEnd).startsWith('<script>globalThis['), true);
		assert.equal(body.includes('customErr'), true);
		assert.equal(body.includes('</script> gateway'), false);

		// HTML without <head> prepends script and errorReportScript
		globalThis.fetch = async () =>
			new Response('<div>fallback</div>', { status: 200 });
		const res2 = await mod.hostErrorPage({ errorPage: '/err.html' }, info, {
			client: 'c-1',
		});
		assert.ok(res2);
		const body2 = await res2.text();
		assert.equal(body2.startsWith('<script>globalThis['), true);
		assert.equal(body2.includes('stompError'), true);
		assert.equal(body2.includes('c-1'), true);
		assert.equal(body2.endsWith('<div>fallback</div>'), true);
	} finally {
		cleanup();
		if (prevLocation === undefined) delete globalThis.location;
		else globalThis.location = prevLocation;
		if (prevFetch === undefined) delete globalThis.fetch;
		else globalThis.fetch = prevFetch;
	}
});
