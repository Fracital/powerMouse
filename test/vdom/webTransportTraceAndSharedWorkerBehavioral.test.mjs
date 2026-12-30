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

test('webTransportTrace: clean, originOf, wispReason, and handshakeStage', async () => {
	const mod = await bundleAndImport('src/transport/webTransportTrace.ts');

	assert.equal(mod.clean('  ok\n\tline\x00!  '), 'ok line !');
	assert.equal(mod.clean('abcdefghij', 8), 'abcde...');
	assert.equal(
		mod.originOf('https://a.test:8443/path?q=1#h'),
		'https://a.test:8443',
	);
	assert.equal(mod.originOf('not a url'), '(not a URL)');

	assert.match(mod.wispReason(0x48), /^0x48 \(destination blocked/);
	assert.match(mod.wispReason(0x02), /^0x02 \(closed voluntarily\)$/);
	assert.match(
		mod.wispReason(0xfe),
		/^0xfe \(a reason Wisp does not define\)$/,
	);

	assert.equal(
		mod.handshakeStage('handshake: datagram channel closed').stage,
		'udp',
	);
	assert.equal(mod.handshakeStage('handshake: timed out').stage, 'quic');
	assert.equal(mod.handshakeStage('no supported version').stage, 'quic');
	assert.match(
		mod.handshakeStage('cryptographic handshake failed: error 120').why,
		/ALPN/,
	);
	assert.match(
		mod.handshakeStage('cryptographic handshake failed: error 42').why,
		/TLS certificate: bad_certificate/,
	);
	assert.equal(
		mod.handshakeStage('SETTINGS lack ENABLE_WEBTRANSPORT').stage,
		'h3',
	);
	assert.match(mod.handshakeStage('status 403').why, /:status 403/);
	assert.equal(mod.handshakeStage('URL has no host').stage, 'setup');
	assert.equal(mod.handshakeStage('connection reset by peer').stage, 'quic');
});

test('webTransportTrace: StageTrace caps steps and emits once', async () => {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export * from './src/transport/webTransportTrace.ts';
				export * from './src/transport/transportLog.ts';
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
	const mod = await import(
		'data:text/javascript;base64,' +
			Buffer.from(code).toString('base64') +
			`#${Math.random()}`
	);

	mod.transportLog.on = false;
	assert.equal(mod.startTrace('off'), null);

	const notes = [];
	const unwatch = mod.watchTransportNotes((n) => notes.push(n));
	mod.transportLog.on = true;
	const trace = mod.startTrace('https://example.test');
	assert.ok(trace);
	for (let i = 0; i < 14; i++) trace.step('quic', `step-${i}`);
	trace.fail('h3', 'status 502');
	trace.fail('page', 'ignored second fail');
	assert.equal(trace.failed, 'h3');
	trace.tell();
	trace.tell();
	assert.equal(notes.length, 1);
	assert.match(notes[0].text, /failed at h3 \(status 502\)/);
	assert.match(notes[0].text, /4 more steps left out/);
	unwatch();
	mod.transportLog.on = false;
});

test('sharedWorker: names worker and injects port into descriptor options', async () => {
	const { sharedWorkerName, withSharedWorker } = await bundleAndImport(
		'src/transport/sharedWorker.ts',
	);
	assert.equal(
		sharedWorkerName('https://host.test/sw.js'),
		'stomp-shared https://host.test/sw.js',
	);

	const base = 'https://host.test/app/';
	const plain = { module: '/m.js', options: ['not-an-object'] };
	assert.deepEqual(withSharedWorker(plain, base), {
		descriptor: plain,
		transfer: [],
	});

	const saved = Object.getOwnPropertyDescriptor(globalThis, 'SharedWorker');
	const fakePort = { id: 'p1' };
	const seen = [];
	class FakeSharedWorker {
		constructor(script, opts) {
			seen.push({ script, opts });
			this.port = fakePort;
		}
		addEventListener() {}
	}
	Object.defineProperty(globalThis, 'SharedWorker', {
		value: FakeSharedWorker,
		configurable: true,
		writable: true,
	});
	try {
		const res = withSharedWorker(
			{ sharedWorker: './worker.js', options: [{ wisp: 'wss://w.test/' }, 2] },
			base,
		);
		assert.equal(res.transfer.length, 1);
		assert.equal(res.transfer[0], fakePort);
		assert.equal(res.descriptor.options[0].wisp, 'wss://w.test/');
		assert.equal(res.descriptor.options[0].sharedWorker, fakePort);
		assert.equal(res.descriptor.options[1], 2);
		assert.equal(seen[0].script, 'https://host.test/app/worker.js');
		assert.equal(seen[0].opts.type, 'module');
	} finally {
		if (saved) Object.defineProperty(globalThis, 'SharedWorker', saved);
		else delete globalThis.SharedWorker;
	}
});
