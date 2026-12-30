import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModule() {
	const outDir = join(
		tmpdir(),
		`stomp-remote-ext-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'remoteExtensions.mjs');
	await esbuild.build({
		entryPoints: ['src/server/remoteExtensions.ts'],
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

function makePair() {
	const makeEnd = () => {
		const listeners = new Map();
		const end = {
			peer: null,
			closed: false,
			start() {},
			close() {
				if (end.closed) return;
				end.closed = true;
				const set = listeners.get('close');
				if (set) for (const fn of [...set]) fn();
			},
			postMessage(data) {
				if (end.closed || !end.peer || end.peer.closed) return;
				const peer = end.peer;
				queueMicrotask(() => {
					const set = peer._listeners.get('message');
					if (set) for (const fn of [...set]) fn({ data });
				});
			},
			addEventListener(type, fn, opts) {
				let set = listeners.get(type);
				if (!set) listeners.set(type, (set = new Set()));
				set.add(fn);
				opts?.signal?.addEventListener('abort', () => set.delete(fn), {
					once: true,
				});
			},
			_listeners: listeners,
		};
		return end;
	};
	const a = makeEnd();
	const b = makeEnd();
	a.peer = b;
	b.peer = a;
	return [a, b];
}

test('server remoteExtensions: serveExtensions and RemoteExtensions round-trip, onChange, 405/503, and renew', async () => {
	const { mod, cleanup } = await loadModule();
	try {
		let hasAny = false;
		let notifyChange = () => {};
		const served = {
			any: () => hasAny,
			ready: async () => {},
			onChange: (fn) => {
				notifyChange = fn;
				return () => {};
			},
			shell: async (_doc, runtime, access) => ({
				json: JSON.stringify({ runtime, access }),
				routes: ['/stomp/extcs/1.js'],
			}),
			script: async (url, origin) =>
				url.includes('bad')
					? { status: 99, type: 'text/javascript', body: '' }
					: {
							status: 200,
							type: 'text/javascript',
							cache: 'max-age=60',
							body: `/*${origin}*/`,
						},
			api: async (body, client) => {
				if (body === 'empty')
					return {
						status: 204,
						type: 'application/json',
						cache: null,
						body: 'x',
					};
				return {
					status: 200,
					type: 'application/json',
					cache: 'no-store',
					body: JSON.stringify({ body, client }),
				};
			},
		};

		const [hubPort, slotPort] = makePair();
		mod.serveExtensions(hubPort, async () => served);

		const remote = new mod.RemoteExtensions();
		assert.equal(remote.any, true);
		remote.bind(slotPort);
		// wait for initial any=false broadcast
		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(remote.any, false);
		assert.equal(
			await remote.shell(
				{ url: 'https://site.example/', top: true, frame: 0 },
				'/rt.js',
				'$s$j',
			),
			null,
		);

		// flip hasAny and notify
		hasAny = true;
		notifyChange();
		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(remote.any, true);

		const shell = await remote.shell(
			{ url: 'https://site.example/', top: true, frame: 0 },
			'/rt.js',
			'$s$j',
		);
		assert.ok(shell);

		// script success and invalid ServedResponse -> 503
		const scriptOk = await remote.script(
			new Request('https://proxy.test/extcs/ok.js'),
			'https://site.example',
		);
		assert.equal(scriptOk.status, 200);
		assert.equal(scriptOk.headers.get('cache-control'), 'max-age=60');
		assert.equal(await scriptOk.text(), '/*https://site.example*/');

		const scriptBad = await remote.script(
			new Request('https://proxy.test/extcs/bad.js'),
			'https://site.example',
		);
		assert.equal(scriptBad.status, 503);

		// api 405 on GET, 200 on POST, 204 empty body
		const getApi = await remote.api(
			new Request('https://proxy.test/extapi', { method: 'GET' }),
			'c1',
		);
		assert.equal(getApi.status, 405);

		const postApi = await remote.api(
			new Request('https://proxy.test/extapi', { method: 'POST', body: 'hi' }),
			'c1',
		);
		assert.equal(postApi.status, 200);
		assert.deepEqual(await postApi.json(), { body: 'hi', client: 'c1' });

		const emptyApi = await remote.api(
			new Request('https://proxy.test/extapi', {
				method: 'POST',
				body: 'empty',
			}),
			'c1',
		);
		assert.equal(emptyApi.status, 204);
		assert.equal(emptyApi.body, null);

		// close triggers renew and replays pending call on the new port
		let renewed = 0;
		remote.renew = async () => {
			renewed++;
			const [newHub, newSlot] = makePair();
			mod.serveExtensions(newHub, async () => served);
			return newSlot;
		};
		slotPort.close();
		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(renewed, 1);

		const afterRenew = await remote.script(
			new Request('https://proxy.test/extcs/after.js'),
			'https://after.example',
		);
		assert.equal(afterRenew.status, 200);
		assert.equal(await afterRenew.text(), '/*https://after.example*/');
	} finally {
		cleanup();
	}
});
