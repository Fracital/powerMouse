import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w554-beh-'));
	const out = path.join(dir, 'web.mjs');
	await build({
		entryPoints: ['src/realm/mdnWebPlatform.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(out).href);
	return {
		mod,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualXMLHttpRequest handles missing/failing transport, timeout, abort, and credentials', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		// Calling send() before open() throws InvalidStateError.
		const unopen = new mod.VirtualXMLHttpRequest();
		assert.throws(
			() => unopen.send(),
			(err) =>
				err instanceof mod.VirtualDOMException &&
				err.name === 'InvalidStateError',
		);

		// Missing transport emits loadstart -> error -> loadend.
		const noTxEvents = [];
		const noTx = new mod.VirtualXMLHttpRequest();
		for (const ev of ['loadstart', 'error', 'loadend']) {
			noTx.addEventListener(ev, () => noTxEvents.push(ev));
		}
		noTx.open('GET', 'https://app.example/none');
		await new Promise((r) => {
			noTx.onloadend = r;
			noTx.send();
		});
		assert.deepEqual(noTxEvents, ['loadstart', 'error', 'loadend']);
		assert.equal(noTx.readyState, 4);

		// Response.error() and rejected transport both emit error -> loadend.
		const errRes = new mod.VirtualXMLHttpRequest({
			transport: async () => mod.VirtualResponse.error(),
		});
		const errEvents = [];
		errRes.addEventListener('error', () => errEvents.push('error'));
		errRes.addEventListener('loadend', () => errEvents.push('loadend'));
		errRes.open('GET', 'https://app.example/err');
		await new Promise((r) => {
			errRes.onloadend = r;
			errRes.send();
		});
		assert.deepEqual(errEvents, ['error', 'loadend']);

		// Timeout fires timeout -> loadend and ignores late resolve.
		let resolveLate;
		const xTimeout = new mod.VirtualXMLHttpRequest({
			transport: () =>
				new Promise((r) => {
					resolveLate = r;
				}),
		});
		const tEvents = [];
		xTimeout.addEventListener('timeout', () => tEvents.push('timeout'));
		xTimeout.addEventListener('load', () => tEvents.push('load'));
		xTimeout.addEventListener('loadend', () => tEvents.push('loadend'));
		xTimeout.timeout = 15;
		xTimeout.open('GET', 'https://app.example/slow');
		await new Promise((r) => {
			xTimeout.onloadend = r;
			xTimeout.send();
		});
		resolveLate(new Response('too-late', { status: 200 }));
		await new Promise((r) => setTimeout(r, 10));
		assert.deepEqual(tEvents, ['timeout', 'loadend']);

		// Abort in flight fires abort -> loadend then resets readyState to 0.
		let seenCreds = null;
		const xAbort = new mod.VirtualXMLHttpRequest({
			transport: (req) => {
				seenCreds = req.credentials;
				return new Promise(() => {});
			},
		});
		const aEvents = [];
		xAbort.addEventListener('abort', () => aEvents.push('abort'));
		xAbort.addEventListener('loadend', () => aEvents.push('loadend'));
		xAbort.withCredentials = true;
		xAbort.open('GET', 'https://app.example/hang');
		xAbort.send();
		assert.throws(
			() => xAbort.send(),
			(err) =>
				err instanceof mod.VirtualDOMException &&
				err.name === 'InvalidStateError',
		);
		xAbort.abort();
		await new Promise((r) => setTimeout(r, 5));
		assert.deepEqual(aEvents, ['abort', 'loadend']);
		assert.equal(xAbort.readyState, 0);
		assert.equal(seenCreds, 'include');
	} finally {
		await cleanup();
	}
});
