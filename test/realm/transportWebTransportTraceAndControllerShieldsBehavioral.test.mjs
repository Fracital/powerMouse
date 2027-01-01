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
					clean,
					originOf,
					wispReason,
					handshakeStage,
					StageTrace,
				} from './src/transport/webTransportTrace.ts';
				export {
					DEFAULT_SHIELDS,
					createShields,
				} from './src/controller/shields.ts';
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

test('webTransportTrace: clean, originOf, wispReason, and handshakeStage classify errors', async () => {
	const { clean, originOf, wispReason, handshakeStage } = await loadModules();

	assert.equal(clean('  ok\n\tline\x00here  '), 'ok line here');
	assert.equal(clean('abcdefghij', 8), 'abcde...');

	assert.equal(
		originOf('https://app.example/a/b?c=1#d'),
		'https://app.example',
	);
	assert.equal(
		originOf(new URL('https://sub.example:8443/p')),
		'https://sub.example:8443',
	);
	assert.equal(originOf('not a url'), '(not a URL)');

	assert.match(wispReason(0x48), /^0x48 \(destination blocked/);
	assert.match(wispReason(0xff), /^0xff \(a reason Wisp does not define\)$/);

	assert.equal(
		handshakeStage('handshake: datagram channel closed').stage,
		'udp',
	);
	assert.equal(handshakeStage('timed out').stage, 'quic');
	assert.match(
		handshakeStage('cryptographic handshake failed: error 120').why,
		/ALPN/,
	);
	assert.match(
		handshakeStage('cryptographic handshake failed: error 42').why,
		/TLS certificate: bad_certificate/,
	);
	assert.equal(handshakeStage('status 403').stage, 'h3');
	assert.equal(handshakeStage('SETTINGS lack WEBTRANSPORT').stage, 'h3');
	assert.equal(handshakeStage('no host in URL').stage, 'setup');
});

test('StageTrace: records first failure stage and caps steps', async () => {
	const { StageTrace } = await loadModules();
	const trace = new StageTrace('session');
	assert.equal(trace.failed, null);
	for (let i = 0; i < 15; i++) trace.step('setup', `s${i}`);
	trace.fail('quic', 'first');
	trace.fail('h3', 'second');
	assert.equal(trace.failed, 'quic');
	trace.tell('done');
});

test('createShields: normalizes hosts, merges defaults, replaces safely, and pushes updates', async () => {
	const { DEFAULT_SHIELDS, createShields } = await loadModules();
	const pushed = [];
	const changed = [];
	const shields = createShields(
		(list) => pushed.push(list),
		(host, state) => changed.push([host, state]),
	);

	assert.equal(shields.has('Example.COM'), false);
	assert.deepEqual(shields.get('Example.COM'), {
		...DEFAULT_SHIELDS,
		host: 'example.com',
	});

	const updated = shields.set('Example.COM', { mode: 'strict', forget: true });
	assert.equal(updated.host, 'example.com');
	assert.equal(updated.mode, 'strict');
	assert.equal(updated.forget, true);
	assert.equal(updated.enabled, true);
	assert.equal(shields.has('EXAMPLE.com'), true);
	assert.equal(pushed.length, 1);
	assert.equal(changed.length, 1);
	assert.equal(changed[0][0], 'example.com');

	shields.replace([null, { host: '' }, { host: 'Other.ORG', enabled: false }]);
	assert.equal(shields.has('example.com'), false);
	assert.equal(shields.has('other.org'), true);
	assert.equal(shields.all().length, 1);
	assert.equal(shields.get('other.org').enabled, false);
	assert.equal(shields.get('other.org').cookies, 'third-party');
	assert.equal(pushed.length, 2);
});
