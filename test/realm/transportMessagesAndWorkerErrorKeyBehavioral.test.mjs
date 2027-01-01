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
					PROXY_METRICS,
					TAO_MARKER,
					KEPT_MARKER,
					BYTES_MARKER,
					siteMetrics,
					workerErrorKey,
					WORKER_ERROR,
					postToPort,
				} from './src/transport/messages.ts';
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

test('messages: siteMetrics unescapes metric names without altering quoted descriptions', async () => {
	const {
		PROXY_METRICS,
		TAO_MARKER,
		KEPT_MARKER,
		BYTES_MARKER,
		siteMetrics,
		workerErrorKey,
		WORKER_ERROR,
	} = await loadModules();

	assert.ok(PROXY_METRICS.includes(TAO_MARKER));
	assert.ok(PROXY_METRICS.includes(KEPT_MARKER));
	assert.ok(PROXY_METRICS.includes(BYTES_MARKER));
	assert.equal(new Set(PROXY_METRICS).size, PROXY_METRICS.length);

	assert.equal(
		siteMetrics('stomp-!custom;dur=1, stomp-!other;desc="keep stomp-!text"'),
		'stomp-custom;dur=1, stomp-other;desc="keep stomp-!text"',
	);
	assert.equal(
		siteMetrics('app;desc="a\\"stomp-!b", stomp-!x'),
		'app;desc="a\\"stomp-!b", stomp-x',
	);
	assert.equal(workerErrorKey('MyStomp'), `${WORKER_ERROR}:MyStomp`);
});

test('messages: postToPort delivers message with and without transferables', async () => {
	const { postToPort } = await loadModules();
	const channel = new MessageChannel();
	const received = [];
	channel.port1.onmessage = (e) => received.push(e.data);

	postToPort(channel.port2, { a: 1 });
	const buf = new ArrayBuffer(4);
	postToPort(channel.port2, { buf }, [buf]);
	assert.equal(buf.byteLength, 0);

	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(received.length, 2);
	assert.deepEqual(received[0], { a: 1 });
	assert.equal(received[1].buf.byteLength, 4);

	channel.port1.close();
	channel.port2.close();
});
