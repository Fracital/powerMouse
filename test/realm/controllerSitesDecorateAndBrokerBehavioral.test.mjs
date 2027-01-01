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
					SITE_RPC,
					SITE_HELLO,
					SITE_INIT,
					DECORATE_RPC,
					answerDecorate,
					decorateOver,
					BrokeredTransport,
					BrokeredPool,
				} from './src/controller/sites.ts';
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

test('sites: answerDecorate and decorateOver round-trip decorate and admit over MessageChannel', async () => {
	const { answerDecorate, decorateOver } = await loadModules();
	const channel = new MessageChannel();
	const seen = [];

	answerDecorate(
		channel.port1,
		async (url, headers) => {
			seen.push(['decorate', url.href, headers]);
			return [...headers, ['X-Added', '1']];
		},
		async (url, origin) => {
			seen.push(['admit', url.href, origin]);
			return origin === 'https://allowed.example';
		},
	);

	const client = decorateOver(channel.port2);
	const outHeaders = await client.decorate(new URL('wss://ws.example/sock'), [
		['Origin', 'https://allowed.example'],
	]);
	assert.deepEqual(outHeaders, [
		['Origin', 'https://allowed.example'],
		['X-Added', '1'],
	]);

	assert.equal(
		await client.admit(
			new URL('https://wt.example/'),
			'https://allowed.example',
		),
		true,
	);
	assert.equal(
		await client.admit(
			new URL('https://wt.example/'),
			'https://denied.example',
		),
		false,
	);
	assert.equal(seen.length, 3);

	channel.port1.close();
	channel.port2.close();
});

test('sites: BrokeredTransport and BrokeredPool route serve, setTransport, and rewritePorts', async () => {
	const { BrokeredTransport, BrokeredPool, decorateOver } = await loadModules();
	const calls = [];
	const hub = {
		call: async (method, args) => {
			calls.push({ method, args });
			if (method === 'serve') {
				const d = decorateOver(args.decorate);
				const headers = await d.decorate(new URL('wss://a.example/'), [
					['A', '1'],
				]);
				const allowed = await d.admit(
					new URL('https://wt.example/'),
					'https://a.example',
				);
				calls.push({ method: 'decorated', headers, allowed });
				args.port.close();
				args.decorate.close();
			}
		},
	};

	const transport = new BrokeredTransport(hub);
	transport.bind(
		async (_url, headers) => [...headers, ['B', '2']],
		async (_url, origin) => origin === 'https://a.example',
	);
	const servedPort = transport.serve();
	await transport.setTransport({ module: 'https://host.example/epoxy.mjs' });
	await new Promise((resolve) => setTimeout(resolve, 20));
	servedPort.close();

	assert.ok(calls.some((c) => c.method === 'serve'));
	assert.ok(calls.some((c) => c.method === 'setTransport'));
	const decorated = calls.find((c) => c.method === 'decorated');
	assert.ok(decorated);
	assert.deepEqual(decorated.headers, [
		['A', '1'],
		['B', '2'],
	]);
	assert.equal(decorated.allowed, true);

	const pool = new BrokeredPool(hub, 2);
	const ports = pool.ports();
	assert.equal(ports.length, 2);
	assert.deepEqual(pool.held(), []);
	for (const p of ports) p.close();
	const rwCall = calls.find((c) => c.method === 'rewritePorts');
	assert.ok(rwCall);
	for (const p of rwCall.args) p.close();
});
