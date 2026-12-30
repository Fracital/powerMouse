import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function bundleAndImport(entryFile) {
	const result = await esbuild.build({
		entryPoints: [path.resolve(root, entryFile)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl =
		'data:text/javascript;base64,' +
		Buffer.from(code).toString('base64') +
		`#${Math.random()}`;
	return import(dataUrl);
}

test('networkPartition: computes same-site, cross-site, fallback, and opaque names', async () => {
	const mod = await bundleAndImport('src/transport/networkPartition.ts');
	assert.equal(mod.NETWORK_PARTITION, '$stomp$network');
	assert.equal(mod.networkPartitionName(null, null, false), 'opaque');
	assert.equal(
		mod.networkPartitionName('https://a.test', 'https://a.test', false),
		'https://a.test same-site',
	);
	assert.equal(
		mod.networkPartitionName('https://a.test', 'https://a.test', true),
		'https://a.test cross-site',
	);
	assert.equal(
		mod.networkPartitionName('https://a.test', 'https://b.test', false),
		'https://a.test cross-site',
	);
	assert.equal(
		mod.networkPartitionName(null, 'https://b.test', false),
		'https://b.test same-site',
	);
});

test('transportLog: dispatches wisp/relay/net notes and isolates throwing listeners', async () => {
	const mod = await bundleAndImport('src/transport/transportLog.ts');
	const received = [];
	const unwatchThrow = mod.watchTransportNotes(() => {
		throw new Error('listener bug');
	});
	const unwatch = mod.watchTransportNotes((note) => received.push(note));

	mod.wispNote('info', 'connected');
	mod.relayNote({ level: 'other', text: 42, verbose: true });
	mod.relayNote({ level: 'warn', text: 'closed' });
	mod.logTransport('opening');
	mod.logTransport('[wt] ready');

	assert.deepEqual(received, [
		{ level: 'info', text: '[wisp] connected' },
		{ level: 'info', text: '42', verbose: true },
		{ level: 'warn', text: 'closed' },
		{ level: 'info', text: '[net] opening', verbose: true },
		{ level: 'info', text: '[wt] ready', verbose: true },
	]);

	unwatch();
	unwatchThrow();
	mod.wispNote('warn', 'ignored');
	assert.equal(received.length, 5);
});

test('transportLog: rideOf and connectionLine describe carrier wrappers and pools', async () => {
	const mod = await bundleAndImport('src/transport/transportLog.ts');
	const wt = { base: { base: { carrier: 'webtransport' } } };
	const ws = { base: { carrier: 'websocket' } };
	const unknown = { base: {} };

	assert.equal(mod.rideOf(wt, true), 'on WebTransport (QUIC datagrams)');
	assert.equal(
		mod.rideOf(wt, false),
		"on WebTransport (the session's QUIC stream)",
	);
	assert.equal(mod.rideOf(ws, false), 'on the WebSocket (TCP)');
	assert.equal(
		mod.rideOf(unknown, false),
		"on the transport's own connection to its relay",
	);

	assert.equal(
		mod.connectionLine(
			wt,
			'3',
			'https://example.test',
			'https://top.test same-site',
			'anonymous',
			2,
		),
		'HTTP/3 to https://example.test, connection 2: QUIC over a Wisp UDP stream, on WebTransport (QUIC datagrams); partition https://top.test same-site, without credentials',
	);
	assert.equal(
		mod.connectionLine(ws, undefined, 'http://example.test', '', 'include'),
		'HTTP (version not reported) to http://example.test: a Wisp TCP stream, on the WebSocket (TCP)',
	);
	assert.equal(
		mod.connectionLine(ws, '2', 'https://example.test', '', 'anonymous'),
		'HTTP/2 to https://example.test: TLS over a Wisp TCP stream, on the WebSocket (TCP); without credentials',
	);
});
