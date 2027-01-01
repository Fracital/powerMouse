import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					cacheMarkOf,
					newCacheSecret,
					useCacheSecret,
				} from './src/server/cacheMarks.ts';
				export {
					chromeProtocol,
					connectionMark,
					connectionTimes,
					readConnectionMark,
				} from './src/transport/responseFacts.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('cacheMarks derives stable 16-char base64url site marks and ignores invalid secrets or null sites', async () => {
	const { cacheMarkOf, newCacheSecret, useCacheSecret } = await loadModules();

	// Before a secret is configured, returns empty string.
	assert.equal(cacheMarkOf('https://example.com'), '');

	const secret = newCacheSecret();
	assert.match(secret, /^[0-9a-f]{64}$/);
	useCacheSecret(secret);

	// Invalid secret is ignored.
	useCacheSecret('not-hex');
	assert.equal(cacheMarkOf(null), '');

	const m1 = cacheMarkOf('https://example.com');
	const m2 = cacheMarkOf('https://example.com');
	const mOther = cacheMarkOf('https://other.test');
	const mCtrl = cacheMarkOf('https://example.com', 'sw-1');
	assert.match(m1, /^[A-Za-z0-9_-]{16}$/);
	assert.equal(m1, m2);
	assert.notEqual(m1, mOther);
	assert.notEqual(m1, mCtrl);

	// Changing the secret rotates marks.
	useCacheSecret(newCacheSecret());
	assert.notEqual(cacheMarkOf('https://example.com'), m1);
});

test('responseFacts handles chromeProtocol, connectionTimes, connectionMark, and readConnectionMark', async () => {
	const {
		chromeProtocol,
		connectionMark,
		connectionTimes,
		readConnectionMark,
	} = await loadModules();

	assert.equal(chromeProtocol('2'), 'h2');
	assert.equal(chromeProtocol('h2'), 'h2');
	assert.equal(chromeProtocol('1.1'), 'http/1.1');
	assert.equal(chromeProtocol('HTTP/1.0'), 'http/1.0');
	assert.equal(chromeProtocol('3'), 'h3');
	assert.equal(chromeProtocol('quic'), null);
	assert.equal(chromeProtocol(42), null);

	assert.equal(connectionTimes(null), null);
	assert.equal(connectionTimes({ reused: 'yes' }), null);
	const full = connectionTimes({
		reused: false,
		dnsStart: 1.24,
		dnsEnd: 3.76,
		connectStart: 4,
		secureStart: 5.5,
		connectEnd: 10.2,
		requestStart: 11.8,
		bad: -1,
	});
	const mark = connectionMark(full);
	assert.equal(mark, '1.2_3.8_4_5.5_10.2_11.8');
	assert.deepEqual(readConnectionMark(mark), {
		reused: false,
		dnsStart: 1.2,
		dnsEnd: 3.8,
		connectStart: 4,
		secureStart: 5.5,
		connectEnd: 10.2,
		requestStart: 11.8,
	});

	assert.equal(connectionMark({ reused: true, requestStart: 2.34 }), 'r_2.3');
	assert.deepEqual(readConnectionMark('r_2.3'), {
		reused: true,
		requestStart: 2.3,
	});
	assert.equal(readConnectionMark('r_1_2'), null);
	assert.equal(readConnectionMark('1_2_3'), null);
});
