import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					normalizeHostname,
					isLoopbackHost,
					parseHostsFile,
					UnifiedHostsTable,
				} from './src/transport/localNetwork.ts';
				export {
					clean,
					originOf,
					wispReason,
					handshakeStage,
				} from './src/transport/webTransportTrace.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('localNetwork classifies loopback hosts, parses hosts files, and enforces precedence', async () => {
	const {
		normalizeHostname,
		isLoopbackHost,
		parseHostsFile,
		UnifiedHostsTable,
	} = await loadModules();

	assert.equal(normalizeHostname(' [::1] '), '::1');
	assert.equal(normalizeHostname(' Example.COM. '), 'example.com');
	assert.equal(isLoopbackHost('localhost'), true);
	assert.equal(isLoopbackHost('app.localhost.'), true);
	assert.equal(isLoopbackHost('127.0.0.1'), true);
	assert.equal(isLoopbackHost('127.42.1.9'), true);
	assert.equal(isLoopbackHost('[::1]'), true);
	assert.equal(isLoopbackHost('::ffff:127.0.0.1'), true);
	assert.equal(isLoopbackHost('example.com'), false);
	assert.equal(isLoopbackHost('127.300.0.1'), false);

	assert.deepEqual(
		parseHostsFile(
			'# comment\n127.0.0.1 app.local api.local # inline\n::1 v6.local\n',
		),
		[
			{ host: 'app.local', ip: '127.0.0.1' },
			{ host: 'api.local', ip: '127.0.0.1' },
			{ host: 'v6.local', ip: '::1' },
		],
	);

	const table = new UnifiedHostsTable();
	assert.equal(table.version, 0);
	table.set('svc.local', '10.0.0.1', 'os');
	table.set('svc.local', '10.0.0.2', 'holywisp');
	table.set('svc.local', '10.0.0.3', 'vibeos');
	assert.equal(table.version, 3);
	assert.equal(table.resolve('svc.local'), '10.0.0.3');

	assert.equal(table.delete('svc.local', 'vibeos'), true);
	assert.equal(table.resolve('svc.local'), '10.0.0.2');
	assert.equal(table.delete('svc.local', 'holywisp'), true);
	assert.equal(table.resolve('svc.local'), '10.0.0.1');
});

test('webTransportTrace sanitizes text, formats wispReason, and maps handshake stages', async () => {
	const { clean, originOf, wispReason, handshakeStage } = await loadModules();

	assert.equal(clean('ok\n\x07line'), 'ok line');
	assert.equal(clean('abcdefghij', 7), 'abcd...');
	assert.equal(
		originOf('https://wt.example:8443/path?q=1'),
		'https://wt.example:8443',
	);
	assert.equal(originOf('not-a-url'), '(not a URL)');

	assert.match(wispReason(0x48), /^0x48 \(destination blocked/);
	assert.match(wispReason(0xfe), /^0xfe \(a reason Wisp does not define\)$/);

	assert.equal(handshakeStage('handshake: timed out').stage, 'quic');
	assert.equal(handshakeStage('datagram channel closed').stage, 'udp');
	assert.match(
		handshakeStage('cryptographic handshake failed: error 120').why,
		/ALPN/,
	);
	assert.equal(handshakeStage('status 404').stage, 'h3');
	assert.equal(handshakeStage('SETTINGS lack ENABLE_WEBTRANSPORT').stage, 'h3');
	assert.equal(handshakeStage('invalid URL').stage, 'setup');
});
