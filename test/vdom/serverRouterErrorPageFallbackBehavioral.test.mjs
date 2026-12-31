import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadRouter() {
	const outDir = join(
		tmpdir(),
		`stomp-router-err-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'router.mjs');
	await esbuild.build({
		entryPoints: ['src/server/Router.ts'],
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

test('server Router: document error page, fallback errorReport, non-Error throw, and pre-matched fast path', async () => {
	const { mod, cleanup } = await loadRouter();
	const origErr = console.error;
	console.error = () => {};
	try {
		const Router = mod.default;
		const r = new Router('/stomp/1/');
		r.routes.set(/^\/(?:alt|doc)\//, () => {
			throw 'string-failure';
		});

		const makeDocReq = (url) => {
			const req = new Request(url);
			Object.defineProperty(req, 'destination', { value: 'document' });
			return req;
		};

		// Fallback regex matches without literal prefix, uses custom errorPage
		r.errorPage = async (_req, status, msg) =>
			new Response(`custom:${status}:${msg}`, { status });
		const custom = await r.route(
			makeDocReq('https://proxy.test/stomp/1/doc/page'),
		);
		assert.equal(custom.status, 500);
		assert.equal(await custom.text(), 'custom:500:string-failure');

		// Throwing errorPage falls back to built-in HTML with errorReport
		r.errorPage = async () => {
			throw new Error('page fail');
		};
		r.errorReport = () => '<script>report()</script>';
		const fallback = await r.route(
			makeDocReq('https://proxy.test/stomp/1/alt/page'),
		);
		assert.equal(fallback.status, 500);
		const fbText = await fallback.text();
		assert.equal(fbText.includes('<script>report()</script>'), true);
		assert.equal(fbText.includes('string-failure'), true);

		// Throwing errorReport is silently omitted
		r.errorReport = () => {
			throw new Error('report fail');
		};
		const noReport = await r.route(
			makeDocReq('https://proxy.test/stomp/1/alt/page2'),
		);
		assert.equal(noReport.status, 500);
		assert.equal((await noReport.text()).includes('report()'), false);

		// Pre-matched fast path bypasses routes lookup
		const fast = await r.route(
			new Request('https://proxy.test/stomp/1/unregistered'),
			undefined,
			{
				url: '/custom',
				handler: (_req, url) => new Response(`fast:${url}`, { status: 201 }),
			},
		);
		assert.equal(fast.status, 201);
		assert.equal(await fast.text(), 'fast:/custom');

		// resolveURL handles kind without trailing slash
		const [resolvedUrl, kind] = r.resolveURL(
			'https://proxy.test/stomp/1/ping;m=abc',
		);
		assert.equal(resolvedUrl, '/ping');
		assert.equal(kind, 'ping');
	} finally {
		console.error = origErr;
		cleanup();
	}
});
