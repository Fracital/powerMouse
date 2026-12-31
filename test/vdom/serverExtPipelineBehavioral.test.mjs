import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadPipeline() {
	const outDir = join(
		tmpdir(),
		`stomp-ext-pipeline-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'pipeline.mjs');
	await esbuild.build({
		stdin: {
			contents: `
				export { ExtensionPipeline } from './src/server/extensions/pipeline.ts';
				export { webRequests } from './src/server/extensions/webRequest.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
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

function installFakeBus(onMessage) {
	const prev = globalThis.BroadcastChannel;
	globalThis.BroadcastChannel = class FakeBroadcastChannel {
		constructor(name) {
			this.name = name;
			this.onmessage = null;
		}
		postMessage(data) {
			const verdict = onMessage(data, this.name);
			if (data?.blocking) {
				queueMicrotask(() => {
					this.onmessage?.({
						data: { t: 'wr-reply', id: data.id, verdict: verdict ?? null },
					});
				});
			}
		}
		close() {}
	};
	return () => {
		if (prev === undefined) delete globalThis.BroadcastChannel;
		else globalThis.BroadcastChannel = prev;
	};
}

test('server extensions pipeline: inactive fast paths and active request/before/send/received/logged', async () => {
	const { mod, cleanup } = await loadPipeline();
	const seen = [];
	let reply = () => null;
	const restoreBus = installFakeBus((msg) => {
		seen.push(msg);
		return reply(msg);
	});
	try {
		const extId = 'a'.repeat(32);
		const registry = {
			get: (id) =>
				id === extId ? { record: { id: extId, enabled: true } } : undefined,
			siteGranted: () => true,
		};
		const pipe = new mod.ExtensionPipeline(registry, '/stomp/d1/');

		// Inactive pipeline returns null/unchanged without dispatching
		assert.equal(pipe.active, false);
		assert.equal(pipe.logs, false);
		assert.equal(
			pipe.request({
				url: 'https://api.example/data',
				method: 'GET',
				destination: 'fetch',
				navigation: false,
				top: false,
				initiator: null,
				site: 'same-origin',
			}),
			null,
		);
		const passthroughHeaders = [['x-a', '1']];
		assert.equal(
			await pipe.send(
				{
					requestId: '0',
					url: 'https://api.example/data',
					method: 'GET',
					type: 'xmlhttprequest',
					initiator: null,
					site: 'same-origin',
					client: 'c1',
				},
				passthroughHeaders,
				() => false,
			),
			passthroughHeaders,
		);

		await mod.webRequests.register(
			'ctx-pipe',
			'/stomp/d1/',
			extId,
			[
				{
					event: 'onBeforeRequest',
					urls: ['https://api.example/*'],
					blocking: true,
				},
				{
					event: 'onBeforeSendHeaders',
					urls: ['https://api.example/*'],
					extra: ['requestHeaders'],
					blocking: true,
				},
				{
					event: 'onSendHeaders',
					urls: ['https://api.example/*'],
					blocking: false,
				},
				{
					event: 'onHeadersReceived',
					urls: ['https://api.example/*'],
					extra: ['responseHeaders'],
					blocking: true,
				},
				{
					event: 'onCompleted',
					urls: ['https://api.example/*'],
					blocking: false,
				},
				{
					event: 'onErrorOccurred',
					urls: ['https://api.example/*'],
					blocking: false,
				},
			],
			true,
		);
		assert.equal(pipe.active, true);
		assert.equal(pipe.logs, true);

		// Extension's own URLs are never intercepted
		assert.equal(
			pipe.request({
				url: `chrome-extension://${extId}/popup.html`,
				method: 'GET',
				destination: 'document',
				navigation: true,
				top: true,
				initiator: null,
				site: 'none',
			}),
			null,
		);

		const req = pipe.request({
			url: 'https://api.example/item',
			method: 'POST',
			destination: 'document',
			navigation: true,
			top: true,
			initiator: 'https://top.example',
			site: 'cross-site',
			client: 'c1',
		});
		assert.ok(req);
		assert.equal(req.type, 'main_frame');
		assert.equal(req.initiator, 'https://top.example');

		// before(): cancel, redirect, and self-redirect ignored
		reply = () => ({ cancel: true });
		assert.deepEqual(await pipe.before(req), {
			cancel: true,
			by: 'webRequest',
		});

		reply = () => ({ redirectUrl: 'https://api.example/other' });
		assert.deepEqual(await pipe.before(req), {
			redirect: 'https://api.example/other',
			by: 'webRequest',
		});

		reply = () => ({ redirectUrl: req.url });
		assert.equal(await pipe.before(req), null);

		// send(): hides internal headers, restores beforeDnr, merges non-conflicting edit
		const dnr = new Map([
			['user-agent', 'OrigUA'],
			['x-added', null],
		]);
		reply = (msg) => {
			if (msg.event !== 'onBeforeSendHeaders') return null;
			const names = msg.details.requestHeaders.map((h) => [h.name, h.value]);
			assert.deepEqual(names, [
				['User-Agent', 'OrigUA'],
				['x-keep', 'v1'],
			]);
			return {
				requestHeaders: [
					{ name: 'User-Agent', value: 'OrigUA' },
					{ name: 'x-keep', value: 'v2' },
					{ name: 'x-ext', value: 'added' },
				],
			};
		};
		const merged = await pipe.send(
			req,
			[
				['User-Agent', 'DnrUA'],
				['x-added', '1'],
				['x-keep', 'v1'],
				['x-stomp-internal', 'secret'],
			],
			(name) => name === 'x-stomp-internal',
			dnr,
		);
		assert.deepEqual(merged, [
			['User-Agent', 'DnrUA'],
			['x-added', '1'],
			['x-keep', 'v2'],
			['x-ext', 'added'],
			['x-stomp-internal', 'secret'],
		]);

		// send(): conflicting edit against DNR-modified header is dropped whole
		reply = (msg) =>
			msg.event === 'onBeforeSendHeaders'
				? {
						requestHeaders: [
							{ name: 'User-Agent', value: 'ExtUA' },
							{ name: 'x-keep', value: 'ignored' },
						],
					}
				: null;
		const dropped = await pipe.send(
			req,
			[
				['User-Agent', 'DnrUA'],
				['x-keep', 'v1'],
			],
			() => false,
			dnr,
		);
		assert.deepEqual(dropped, [
			['User-Agent', 'DnrUA'],
			['x-keep', 'v1'],
		]);

		// received(): cancel, redirect, and header replacement
		reply = () => ({ cancel: true });
		assert.deepEqual(await pipe.received(req, 200, 'OK', [['x-r', '1']]), {
			cancel: true,
		});
		reply = () => ({ redirectUrl: 'https://api.example/r2' });
		assert.deepEqual(await pipe.received(req, 302, 'Found', []), {
			redirect: 'https://api.example/r2',
		});
		reply = () => ({ responseHeaders: [{ name: 'x-r', value: '2' }] });
		assert.deepEqual(await pipe.received(req, 200, 'OK', [['x-r', '1']]), {
			headers: [['x-r', '2']],
		});

		// logged(): onCompleted and onErrorOccurred
		pipe.logged({
			url: req.url,
			method: 'POST',
			destination: 'fetch',
			client: 'c1',
			status: 200,
			cached: true,
		});
		pipe.logged({
			url: req.url,
			method: 'POST',
			destination: 'fetch',
			client: 'c1',
			status: 0,
			error: 'blocked',
			kind: 'blocked',
		});
		pipe.logged({
			url: req.url,
			method: 'POST',
			destination: 'fetch',
			client: 'c1',
			status: 0,
			error: 'failed',
			kind: 'network',
		});
		const completed = seen.find((m) => m.event === 'onCompleted');
		const errors = seen.filter((m) => m.event === 'onErrorOccurred');
		assert.equal(completed?.details.requestId, req.requestId);
		assert.equal(completed?.details.fromCache, true);
		assert.equal(errors[0]?.details.error, 'net::ERR_BLOCKED_BY_CLIENT');
		assert.equal(errors[1]?.details.error, 'net::ERR_FAILED');
	} finally {
		mod.webRequests.forget(extIdCleanup);
		restoreBus();
		cleanup();
	}
});

const extIdCleanup = 'a'.repeat(32);
