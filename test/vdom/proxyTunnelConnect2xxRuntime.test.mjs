import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const enc = new TextEncoder();
const dec = new TextDecoder();

async function loadProxyTunnel() {
	const result = await esbuild.build({
		entryPoints: ['src/transport/proxyTunnel.ts'],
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

function makePacket(type, streamId, payload) {
	const out = new Uint8Array(5 + payload.byteLength);
	out[0] = type;
	const dv = new DataView(out.buffer);
	dv.setUint32(1, streamId, true);
	out.set(payload, 5);
	return out;
}

function makeConnect(streamId, host, port) {
	const hb = enc.encode(host);
	const payload = new Uint8Array(3 + hb.byteLength);
	payload[0] = 0x01;
	new DataView(payload.buffer).setUint16(1, port, true);
	payload.set(hb, 3);
	return makePacket(0x01, streamId, payload);
}

async function runConnectCase(mod, statusLine, trailing = '') {
	let innerReadCtrl;
	const sentToInner = [];
	const inner = {
		read: new ReadableStream({
			start(ctrl) {
				innerReadCtrl = ctrl;
			},
		}),
		write: new WritableStream({
			write(chunk) {
				sentToInner.push(chunk.slice());
			},
		}),
	};

	const wrapped = mod.wrapWispPipeWithProxy(inner, {
		type: 'http',
		host: 'proxy.example',
		port: 8080,
	});
	const writer = wrapped.write.getWriter();
	const reader = wrapped.read.getReader();

	await writer.write(makeConnect(7, 'target.example', 443));
	// Queue client payload while handshake is in flight.
	await writer.write(makePacket(0x02, 7, enc.encode('hello')));

	const respBytes = enc.encode(`${statusLine}\r\n\r\n${trailing}`);
	innerReadCtrl.enqueue(makePacket(0x02, 7, respBytes).buffer);
	innerReadCtrl.close();

	const received = [];
	for (;;) {
		const { value, done } = await reader.read();
		if (done) break;
		received.push(new Uint8Array(value));
	}
	writer.releaseLock();
	reader.releaseLock();
	return { received, sentToInner };
}

test('HTTP CONNECT accepts any 2xx response per RFC 9110 section 9.3.6', async () => {
	const mod = await loadProxyTunnel();

	for (const line of [
		'HTTP/1.1 200 Connection Established',
		'HTTP/1.1 201 Created',
		'HTTP/1.1 204 No Content',
		'HTTP/1.0 299 OK',
	]) {
		const { received, sentToInner } = await runConnectCase(mod, line, 'tail');
		assert.equal(received.length, 1, line);
		assert.equal(received[0][0], 0x02, `expected DATA for ${line}`);
		assert.equal(dec.decode(received[0].subarray(5)), 'tail', line);

		const lastSent = sentToInner[sentToInner.length - 1];
		assert.equal(lastSent[0], 0x02, `expected queued DATA sent for ${line}`);
		assert.equal(dec.decode(lastSent.subarray(5)), 'hello', line);
	}

	const blocked = await runConnectCase(mod, 'HTTP/1.1 407 Proxy Auth Required');
	assert.equal(blocked.received.length, 1);
	assert.equal(blocked.received[0][0], 0x04);
	assert.equal(blocked.received[0][5], 0x48);

	const refused = await runConnectCase(mod, 'HTTP/1.1 302 Found');
	assert.equal(refused.received.length, 1);
	assert.equal(refused.received[0][0], 0x04);
	assert.equal(refused.received[0][5], 0x44);
});
