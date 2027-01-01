import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					privateChannel,
					messageOf,
					onPort,
					closePort,
					replayOf,
				} from './src/transport/ports.ts';
				export {
					ECH_KEPT,
					echCache,
					withEchCache,
				} from './src/transport/echCache.ts';
			`,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('ports: privateChannel, onPort, messageOf, replayOf, and closePort', async () => {
	const { privateChannel, messageOf, onPort, closePort, replayOf } =
		await loadModules();

	const [p1, p2] = privateChannel();
	const received = [];
	onPort(p1, 'message', (data, ports) => {
		received.push({ data, portCount: ports.length });
	});

	const [sub1, sub2] = privateChannel();
	p2.postMessage({ ok: true }, [sub1]);
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(received.length, 1);
	assert.deepEqual(received[0], { data: { ok: true }, portCount: 1 });

	const ev1 = new MessageEvent('message', { data: 'hi' });
	const ev2 = new MessageEvent('message', { data: 'hi' });
	replayOf(ev1, ev2);
	assert.deepEqual(messageOf(ev2), { data: 'hi', ports: [] });

	closePort(sub2);
	closePort(p1);
	closePort(p2);
});

test('echCache: withEchCache leaves options unchanged when ech_dns missing or indexedDB absent', async () => {
	const { ECH_KEPT, withEchCache, echCache } = await loadModules();
	assert.equal(ECH_KEPT, 1000);

	const noDns = [{ wisp: 'wss://a.example/wisp/' }];
	assert.equal(withEchCache(noDns), noDns);

	const withCustom = [
		{ ech_dns: 'https://dns.example/dns-query', ech_cache: null },
	];
	assert.equal(withEchCache(withCustom), withCustom);

	const prevIdb = globalThis.indexedDB;
	delete globalThis.indexedDB;
	try {
		const opts = [{ ech_dns: 'https://dns.example/dns-query' }];
		assert.equal(withEchCache(opts), opts);
		assert.deepEqual(await echCache().load(), []);
	} finally {
		if (prevIdb !== undefined) globalThis.indexedDB = prevIdb;
	}
});
