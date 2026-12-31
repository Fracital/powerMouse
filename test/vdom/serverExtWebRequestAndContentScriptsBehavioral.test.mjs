import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModule(entry, name) {
	const outDir = join(
		tmpdir(),
		`stomp-${name}-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, `${name}.mjs`);
	await esbuild.build({
		entryPoints: [entry],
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

test('server extensions webRequest: webRequestType and WebRequests lifecycle', async () => {
	const { mod, cleanup } = await loadModule(
		'src/server/extensions/webRequest.ts',
		'webRequest',
	);
	try {
		assert.equal(mod.WEB_REQUEST_BUDGET_MS, 500);
		assert.equal(mod.webRequestType('document', true, true), 'main_frame');
		assert.equal(mod.webRequestType('document', true, false), 'sub_frame');
		assert.equal(mod.webRequestType('iframe', true, false), 'sub_frame');
		assert.equal(mod.webRequestType('style', false, false), 'stylesheet');
		assert.equal(mod.webRequestType('script', false, false), 'script');
		assert.equal(mod.webRequestType('worker', false, false), 'other');
		assert.equal(mod.webRequestType('image', false, false), 'image');
		assert.equal(mod.webRequestType('font', false, false), 'font');
		assert.equal(mod.webRequestType('object', false, false), 'object');
		assert.equal(mod.webRequestType('video', false, false), 'media');
		assert.equal(mod.webRequestType('report', false, false), 'csp_report');
		assert.equal(mod.webRequestType('websocket', false, false), 'websocket');
		assert.equal(mod.webRequestType('', false, false), 'xmlhttprequest');
		assert.equal(mod.webRequestType('fetch', true, true), 'main_frame');
		assert.equal(mod.webRequestType('manifest', false, false), 'other');

		const wr = new mod.WebRequests();
		assert.equal(wr.any, false);
		assert.equal(wr.completes, false);

		await wr.register(
			'ctx1',
			'/stomp/d1/',
			'ext1',
			[
				{
					event: 'onCompleted',
					urls: ['https://api.example/*'],
					types: ['xmlhttprequest'],
					blocking: false,
				},
			],
			false,
		);
		assert.equal(wr.any, true);
		assert.equal(wr.completes, true);

		// Web Store URLs and initiators are skipped
		assert.equal(
			await wr.dispatch(
				'/stomp/d1/',
				'onCompleted',
				{
					url: 'https://chromewebstore.google.com/detail/x',
					type: 'xmlhttprequest',
					tabId: 1,
				},
				() => true,
			),
			null,
		);
		assert.equal(
			await wr.dispatch(
				'/stomp/d1/',
				'onCompleted',
				{
					url: 'https://api.example/x',
					initiator: 'https://chromewebstore.google.com',
					type: 'xmlhttprequest',
					tabId: 1,
				},
				() => true,
			),
			null,
		);

		wr.forget('ext1');
		assert.equal(wr.any, false);
		assert.equal(wr.completes, false);
	} finally {
		cleanup();
	}
});

test('server extensions contentScripts: shellOf and entryRoute', async () => {
	const { mod, cleanup } = await loadModule(
		'src/server/extensions/contentScripts.ts',
		'contentScripts',
	);
	try {
		const shell = mod.shellOf({
			runtime: '/stomp/ext-runtime.js',
			json: '{"ok":true}',
			routes: ['/stomp/d1/extcs/id/1/a.js', '/stomp/d1/extcs/id/1/b.js'],
		});
		const html = shell.head(' async', ' nonce="n1"');
		assert.ok(
			html.includes('<script async src="/stomp/ext-runtime.js"></script>'),
		);
		assert.ok(html.includes('<script nonce="n1">self.'));
		assert.ok(html.includes('?.prepare({"ok":true});</script>'));
		assert.ok(
			html.includes('<script async src="/stomp/d1/extcs/id/1/a.js"></script>'),
		);
		assert.ok(
			html.includes('<script async src="/stomp/d1/extcs/id/1/b.js"></script>'),
		);

		const route = mod.entryRoute(
			'/stomp/d1/',
			{ record: { id: 'extabc', generation: 3 } },
			{ key: 'entry0' },
		);
		assert.match(route, /^\/stomp\/d1\/[^/]+\/extabc\/3\/entry0\.js$/);
	} finally {
		cleanup();
	}
});
