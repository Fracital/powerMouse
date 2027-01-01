import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadResponseFacts() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					chromeProtocol,
					connectionMark,
					readConnectionMark,
					connectionTimes,
					laterConnection,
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
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('chromeProtocol maps HTTP version tokens to nextHopProtocol names', async () => {
	const { chromeProtocol } = await loadResponseFacts();

	assert.equal(chromeProtocol('1.1'), 'http/1.1');
	assert.equal(chromeProtocol('HTTP/1.1'), 'http/1.1');
	assert.equal(chromeProtocol('1.0'), 'http/1.0');
	assert.equal(chromeProtocol('0.9'), 'http/0.9');
	assert.equal(chromeProtocol('2'), 'h2');
	assert.equal(chromeProtocol('h2'), 'h2');
	assert.equal(chromeProtocol('HTTP/2.0'), 'h2');
	assert.equal(chromeProtocol('3'), 'h3');
	assert.equal(chromeProtocol('h3'), 'h3');

	assert.equal(chromeProtocol(''), null);
	assert.equal(chromeProtocol('quic'), null);
	assert.equal(chromeProtocol(null), null);
	assert.equal(chromeProtocol(2), null);
});

test('connectionMark and readConnectionMark roundtrip timing steps and validate input', async () => {
	const {
		connectionMark,
		readConnectionMark,
		connectionTimes,
		laterConnection,
	} = await loadResponseFacts();

	const full = {
		reused: false,
		dnsStart: 1,
		dnsEnd: 5,
		connectStart: 6,
		secureStart: 10,
		connectEnd: 20,
		requestStart: 21,
	};
	const mark = connectionMark(full);
	assert.deepEqual(readConnectionMark(mark), full);

	const reused = { reused: true, requestStart: 3 };
	assert.deepEqual(readConnectionMark(connectionMark(reused)), reused);

	// laterConnection shifts all defined steps
	assert.deepEqual(laterConnection(reused, 10), {
		reused: true,
		requestStart: 13,
	});

	// Invalid marks and connectionTimes return null
	assert.equal(readConnectionMark(''), null);
	assert.equal(readConnectionMark('not-a-mark'), null);
	assert.equal(connectionTimes(null), null);
	assert.equal(connectionTimes({ reused: 'yes' }), null);
	assert.deepEqual(
		connectionTimes({ reused: false, dnsStart: -1, connectEnd: 12 }),
		{ reused: false, connectEnd: 12 },
	);
});
