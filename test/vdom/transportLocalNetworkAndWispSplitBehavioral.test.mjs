import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					normalizeHostname,
					isLoopbackHost,
					parseHostsFile,
				} from './src/transport/localNetwork.ts';
				export { Meter } from './src/transport/wispSplit.ts';
			`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64') +
		`#${++harnessId}`;
	return await import(url);
}

test('normalizeHostname trims, lowercases, strips brackets and trailing dot', async () => {
	const { normalizeHostname } = await loadModules();

	assert.equal(normalizeHostname('  Example.COM.  '), 'example.com');
	assert.equal(normalizeHostname('LOCALHOST.'), 'localhost');
	assert.equal(normalizeHostname('[::1]'), '::1');
	assert.equal(normalizeHostname(' [2001:DB8::1] '), '2001:db8::1');
	assert.equal(normalizeHostname('[::1].'), '[::1]');
	assert.equal(normalizeHostname(''), '');
	assert.equal(normalizeHostname('   \t\r\n  '), '');
	assert.equal(normalizeHostname('example.com..'), 'example.com.');
});

test('isLoopbackHost classifies domains, IPv4, and IPv6 literals', async () => {
	const { isLoopbackHost } = await loadModules();

	// Domains
	for (const host of [
		'localhost',
		'LOCALHOST',
		'localhost.',
		'sub.localhost',
		'a.b.localhost.',
	]) {
		assert.equal(isLoopbackHost(host), true, `expected loopback for ${host}`);
	}
	for (const host of [
		'',
		'   ',
		'notlocalhost',
		'localhost.example.com',
		'example.com',
	]) {
		assert.equal(
			isLoopbackHost(host),
			false,
			`expected non-loopback for ${host}`,
		);
	}

	// IPv4 127.0.0.0/8
	for (const ip of [
		'127.0.0.0',
		'127.0.0.1',
		' 127.1.2.3 ',
		'127.255.255.255',
	]) {
		assert.equal(isLoopbackHost(ip), true, `expected loopback for ${ip}`);
	}
	for (const ip of [
		'126.255.255.255',
		'128.0.0.1',
		'127.0.0.256',
		'127.0.0',
		'127.0.0.1.2',
		'127.0001.0.1',
		'127.0.0.a',
		'192.168.1.1',
		'0.0.0.0',
	]) {
		assert.equal(isLoopbackHost(ip), false, `expected non-loopback for ${ip}`);
	}

	// IPv6 and IPv4-mapped IPv6
	for (const ip of [
		'::1',
		'[::1]',
		'0:0:0:0:0:0:0:1',
		'[0:0:0:0:0:0:0:1]',
		'::ffff:127.0.0.1',
		'[::FFFF:127.1.2.3]',
		'::ffff:127.255.255.255',
	]) {
		assert.equal(isLoopbackHost(ip), true, `expected loopback for ${ip}`);
	}
	for (const ip of [
		'::',
		'::2',
		'::ffff:192.168.1.1',
		'::ffff:127.0.0.256',
		'::ffff:128.0.0.1',
	]) {
		assert.equal(isLoopbackHost(ip), false, `expected non-loopback for ${ip}`);
	}
});

test('parseHostsFile handles CRLF, comments, aliases, and normalization', async () => {
	const { parseHostsFile } = await loadModules();

	const input = [
		'# leading comment',
		'   ',
		'127.0.0.1\tlocalhost   LOCALHOST.DEV. # inline comment',
		'orphan-token-only',
		'::1   ip6-localhost  ip6-loopback',
		'10.0.0.5  App.Internal.   [API.Internal]',
		'192.168.1.20 final.host',
	].join('\r\n');

	assert.deepEqual(parseHostsFile(input), [
		{ host: 'localhost', ip: '127.0.0.1' },
		{ host: 'localhost.dev', ip: '127.0.0.1' },
		{ host: 'ip6-localhost', ip: '::1' },
		{ host: 'ip6-loopback', ip: '::1' },
		{ host: 'app.internal', ip: '10.0.0.5' },
		{ host: 'api.internal', ip: '10.0.0.5' },
		{ host: 'final.host', ip: '192.168.1.20' },
	]);
	assert.deepEqual(parseHostsFile(''), []);
	assert.deepEqual(parseHostsFile('# only comment\n   # indented\n'), []);
});

test('Meter decays bytes exponentially with a 500ms half-life', async () => {
	const { Meter } = await loadModules();
	const originalNow = performance.now;
	let fakeNow = 1000;
	performance.now = () => fakeNow;

	try {
		const meter = new Meter();
		assert.equal(meter.value, 0);

		meter.add(1000);
		assert.equal(meter.value, 1000);

		// One half-life (500ms) -> 500
		fakeNow = 1500;
		assert.ok(Math.abs(meter.value - 500) < 1e-9);

		// Add 300 after decaying to 500 -> 800
		meter.add(300);
		assert.ok(Math.abs(meter.value - 800) < 1e-9);

		// Two half-lives (1000ms) -> 200
		fakeNow = 2500;
		assert.ok(Math.abs(meter.value - 200) < 1e-9);
	} finally {
		performance.now = originalNow;
	}
});
