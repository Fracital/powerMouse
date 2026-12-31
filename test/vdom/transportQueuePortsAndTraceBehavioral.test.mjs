import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const outDir = join(
		tmpdir(),
		`stomp-transport-qpt-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outQueue = join(outDir, 'requestQueue.mjs');
	const outPorts = join(outDir, 'ports.mjs');
	const outTrace = join(outDir, 'webTransportTrace.mjs');
	const outLog = join(outDir, 'transportLog.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: ['src/transport/requestQueue.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outQueue,
		}),
		esbuild.build({
			entryPoints: ['src/transport/ports.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outPorts,
		}),
		esbuild.build({
			entryPoints: ['src/transport/webTransportTrace.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outTrace,
		}),
		esbuild.build({
			entryPoints: ['src/transport/transportLog.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outLog,
		}),
	]);
	const [queue, ports, trace] = await Promise.all([
		import(pathToFileURL(outQueue).href),
		import(pathToFileURL(outPorts).href),
		import(pathToFileURL(outTrace).href),
	]);
	return {
		queue,
		ports,
		trace,
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('transport requestQueue, ports, and webTransportTrace behavioral', async () => {
	const { queue, ports, trace, cleanup } = await loadModules();
	try {
		// requestQueue
		assert.equal(queue.REQUEST_QUEUE, '$stomp$queue');
		assert.equal(queue.SEEN_URGENCY, 1);
		assert.equal(queue.FIRST_IMAGES_URGENCY, 2);
		assert.equal(
			queue.queueValue(2, true, 'req-1', 1234, false),
			'2 credentialed req-1 1234',
		);
		assert.equal(
			queue.queueValue(1, false, 'img-9', 5678, true),
			'1 anonymous img-9 5678 image',
		);

		// ports: privateChannel, onPort, messageOf, replayOf, closePort
		const [p1, p2] = ports.privateChannel();
		let received;
		try {
			received = await new Promise((resolve) => {
				ports.onPort(p1, 'message', (data, transferred) => {
					resolve({ data, portCount: transferred.length });
				});
				const [sub1, sub2] = ports.privateChannel();
				p2.postMessage({ hello: 'world' }, [sub1]);
				ports.closePort(sub2);
			});
		} finally {
			ports.closePort(p1);
			ports.closePort(p2);
		}
		assert.deepEqual(received, { data: { hello: 'world' }, portCount: 1 });

		const origEv = new MessageEvent('message', { data: 'abc' });
		const replayEv = new MessageEvent('message', { data: 'abc' });
		ports.replayOf(origEv, replayEv);
		assert.deepEqual(ports.messageOf(replayEv)?.data, 'abc');

		// webTransportTrace: clean, originOf, wispReason, handshakeStage
		assert.equal(trace.clean('  hi\n\tthere\u0000!  '), 'hi there !');
		assert.equal(trace.clean('abcdefghij', 8), 'abcde...');
		assert.equal(
			trace.originOf('https://example.com:8443/path?secret=1#h'),
			'https://example.com:8443',
		);
		assert.equal(trace.originOf('not a url'), '(not a URL)');
		assert.equal(
			trace.wispReason(0x48),
			'0x48 (destination blocked by the relay (or the relay relays no UDP))',
		);
		assert.equal(
			trace.wispReason(0xfe),
			'0xfe (a reason Wisp does not define)',
		);
		assert.deepEqual(
			trace.handshakeStage('handshake: datagram channel closed'),
			{
				stage: 'udp',
				why: 'the Wisp UDP stream closed during the handshake',
			},
		);
		assert.equal(trace.handshakeStage('timed out').stage, 'quic');
		assert.match(
			trace.handshakeStage('supported version mismatch').why,
			/QUIC version/,
		);
		assert.match(
			trace.handshakeStage('invalid peer certificate: UnknownIssuer').why,
			/TLS certificate/,
		);
		assert.match(
			trace.handshakeStage('cryptographic handshake failed: error 120').why,
			/ALPN/,
		);
		assert.match(
			trace.handshakeStage('SETTINGS lack ENABLE_WEBTRANSPORT').why,
			/SETTINGS/,
		);
		assert.deepEqual(trace.handshakeStage('status 403'), {
			stage: 'h3',
			why: 'extended CONNECT answered :status 403 (only 200 is a session)',
		});
		assert.equal(trace.handshakeStage('no host in URL').stage, 'setup');
		assert.equal(trace.handshakeStage('unexpected close').stage, 'quic');

		// startTrace returns null when transportLog is off
		assert.equal(trace.startTrace('disabled'), null);
		const st = new trace.StageTrace('session');
		for (let i = 0; i < 14; i++) st.step('setup', `s${i}`);
		st.fail('quic', 'first failure');
		st.fail('h3', 'second failure');
		assert.equal(st.failed, 'quic');
		st.tell('ignored');
		st.tell('already told');
	} finally {
		cleanup();
	}
});
