import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleAndImport(relEntry) {
	const result = await esbuild.build({
		entryPoints: [repoRoot + '/' + relEntry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`;
	return import(dataUrl);
}

test('StreamTransport opens UDP/TCP/TLS stream ports and closes kept port on failure', async () => {
	const mod = await bundleAndImport('src/transport/StreamTransport.ts');
	const StreamTransport = mod.default;

	const calls = [];
	const transport = Object.create(StreamTransport.prototype);
	transport.rpc = {
		async call(method, payload, transfer) {
			calls.push({ method, payload, transfer });
			if (payload.host === 'fail.test') {
				payload.stream.close();
				return { result: 'failure', error: 'relay refused' };
			}
			return { result: 'success' };
		},
	};

	const udpPort = await transport.stream('udp', 'stun.test', 3478);
	assert.equal(calls[0].method, 'udp');
	assert.equal(calls[0].payload.host, 'stun.test');
	assert.equal(calls[0].payload.port, 3478);
	assert.equal(calls[0].transfer.length, 1);
	assert.equal(calls[0].transfer[0], calls[0].payload.stream);
	assert.notEqual(udpPort, calls[0].payload.stream);
	udpPort.close();
	calls[0].payload.stream.close();

	const tcpPort = await transport.stream('tcp', 'turn.test', 3478);
	assert.equal(calls[1].method, 'tcp');
	assert.equal(calls[1].payload.tls, false);
	tcpPort.close();
	calls[1].payload.stream.close();

	const tlsPort = await transport.stream('tcp', 'turns.test', 5349, true);
	assert.equal(calls[2].method, 'tcp');
	assert.equal(calls[2].payload.tls, true);
	tlsPort.close();
	calls[2].payload.stream.close();

	await assert.rejects(
		() => transport.stream('udp', 'fail.test', 1234),
		/relay refused/,
	);
});
