import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { LoopbackRouter, UnifiedHostsTable, isLoopbackHost, parseHostsFile } =
	await loadModule('src/transport/localNetwork.ts');

describe('src/transport/localNetwork LoopbackRouter', () => {
	test('rejects duplicate binds, dispatches HTTP with Host header, and clears on unlisten', async () => {
		const router = new LoopbackRouter();
		assert.throws(
			() => router.bind({ proto: 'http', ip: '127.0.0.1', port: 0 }),
			RangeError,
		);

		let seenHost = '';
		const binding = router.bind({
			proto: 'http',
			ip: '127.0.0.1',
			port: 8080,
			owner: 'app-a',
			httpHandler: (req) => {
				seenHost = req.headers.Host ?? '';
				return new Response('from-a');
			},
		});
		assert.equal(binding.id, 'lb-1');
		assert.throws(
			() => router.bind({ proto: 'http', ip: '127.0.0.1', port: 8080 }),
			(err) => err.code === 'EADDRINUSE',
		);

		assert.deepEqual(router.listListeners(), [
			{
				id: 'lb-1',
				proto: 'http',
				ip: '127.0.0.1',
				port: 8080,
				reuseAddr: false,
				exclusiveAddrUse: false,
				owner: 'app-a',
			},
		]);

		const res = await router.dispatchHttp({
			url: 'http://127.0.0.1:8080/hello',
			method: 'GET',
			headers: {},
		});
		assert.ok(res);
		assert.equal(await res.text(), 'from-a');
		assert.equal(seenHost, '127.0.0.1:8080');

		assert.equal(router.unlisten(binding.id), true);
		assert.equal(router.unlisten(binding.id), false);
		assert.equal(
			await router.dispatchHttp({
				url: 'http://127.0.0.1:8080/hello',
				method: 'GET',
				headers: {},
			}),
			null,
		);
	});

	test('handles reuseAddr, exclusiveAddrUse, IPv6/wildcard matching, and hostsTable dispatch', async () => {
		const router = new LoopbackRouter();
		const r1 = router.bind({
			proto: 'tcp',
			ip: '::',
			port: 9090,
			reuseAddr: true,
			httpHandler: () => new Response('from-v6'),
		});
		const r2 = router.bind({
			proto: 'tcp',
			ip: '::',
			port: 9090,
			reuseAddr: true,
			httpHandler: () => new Response('from-v6-new'),
		});
		assert.throws(
			() =>
				router.bind({
					proto: 'tcp',
					ip: '127.0.0.1',
					port: 9090,
					exclusiveAddrUse: true,
				}),
			(err) => err.code === 'EADDRINUSE',
		);

		assert.equal(router.match('tcp', '::1', 9090)?.id, r2.id);
		assert.equal(router.match('tcp', '::ffff:127.0.0.1', 9090)?.id, r2.id);

		const hosts = new UnifiedHostsTable();
		hosts.set('dev.local', '127.0.0.1', 'vibeos');
		const res = await router.dispatchHttp(
			{
				url: 'http://dev.local:9090/api',
				method: 'GET',
				headers: { host: 'dev.local:9090' },
			},
			hosts,
		);
		assert.ok(res);
		assert.equal(await res.text(), 'from-v6-new');

		assert.equal(router.unlisten({ proto: 'tcp', ip: '::', port: 9090 }), true);
		assert.equal(router.match('tcp', 'localhost', 9090), null);
		assert.ok(r1.id !== r2.id);
	});
});

describe('src/transport/localNetwork hosts helpers', () => {
	test('UnifiedHostsTable enforces vibeos > holywisp > os precedence', () => {
		const table = new UnifiedHostsTable();
		table.set('svc.test', '1.1.1.1', 'os');
		table.set('svc.test', '2.2.2.2', 'holywisp');
		table.set('svc.test', '3.3.3.3', 'vibeos');
		assert.equal(table.resolve('SVC.TEST.'), '3.3.3.3');
		assert.equal(table.version, 3);

		assert.equal(table.delete('svc.test', 'vibeos'), true);
		assert.equal(table.resolve('svc.test'), '2.2.2.2');
		assert.equal(table.delete('svc.test', 'holywisp'), true);
		assert.equal(table.resolve('svc.test'), '1.1.1.1');
	});

	test('isLoopbackHost and parseHostsFile classify loopback and strip comments', () => {
		assert.equal(isLoopbackHost('localhost'), true);
		assert.equal(isLoopbackHost('sub.localhost'), true);
		assert.equal(isLoopbackHost('127.0.0.1'), true);
		assert.equal(isLoopbackHost('[::1]'), true);
		assert.equal(isLoopbackHost('::ffff:127.0.0.2'), true);
		assert.equal(isLoopbackHost('example.com'), false);

		const parsed = parseHostsFile(
			[
				'# comment line',
				'127.0.0.1 LocalHost app.local # trailing comment',
				'::1 ip6-local',
				'   ',
			].join('\n'),
		);
		assert.deepEqual(parsed, [
			{ host: 'localhost', ip: '127.0.0.1' },
			{ host: 'app.local', ip: '127.0.0.1' },
			{ host: 'ip6-local', ip: '::1' },
		]);
	});
});
