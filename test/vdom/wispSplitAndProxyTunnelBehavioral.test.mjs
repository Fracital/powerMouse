import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function load(entry) {
	const out = await esbuild.build({
		entryPoints: [path.join(root, entry)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

function makePacket(type, streamId, payload = []) {
	const out = new Uint8Array(5 + payload.length);
	out[0] = type;
	out[1] = streamId & 0xff;
	out[2] = (streamId >>> 8) & 0xff;
	out[3] = (streamId >>> 16) & 0xff;
	out[4] = (streamId >>> 24) & 0xff;
	out.set(payload, 5);
	return out;
}

const streamOf = (buf) => {
	const u = new Uint8Array(buf);
	return (u[1] | (u[2] << 8) | (u[3] << 16) | (u[4] << 24)) >>> 0;
};

test('WispSplit replays greeting to secondary lanes, remaps stream IDs, and Meter tracks bytes', async () => {
	const { Meter, WispSplit } = await load('src/transport/wispSplit.ts');
	const meter = new Meter();
	meter.add(1024);
	assert.ok(meter.value > 500 && meter.value <= 1024);

	let relayIn;
	const relaySent = [];
	const split = new WispSplit({
		read: new ReadableStream({
			start(controller) {
				relayIn = controller;
			},
		}),
		write: new WritableStream({
			write(packet) {
				relaySent.push(packet.slice());
			},
		}),
	});

	const lane1 = split.attachLocal(meter);
	const lane2 = split.attachLocal();
	assert.equal(split.lanes, 2);

	const r1 = lane1.read.getReader();
	const r2 = lane2.read.getReader();
	const w1 = lane1.write.getWriter();
	const w2 = lane2.write.getWriter();

	// Relay sends CONTINUE(0) -> completes v1 greeting once primary speaks
	relayIn.enqueue(makePacket(0x03, 0, [64, 0, 0, 0]).buffer);
	assert.equal((await r1.read()).value.byteLength, 9);

	// Both lanes open stream 1; relay must see distinct stream IDs
	await w1.write(makePacket(0x01, 1, [1]));
	await w2.write(makePacket(0x01, 1, [2]));
	assert.equal((await r2.read()).value.byteLength, 9); // replayed CONTINUE(0)
	assert.equal(relaySent.length, 2);
	const id1 = streamOf(relaySent[0]);
	const id2 = streamOf(relaySent[1]);
	assert.notEqual(id1, id2);

	// Relay replies to id2 -> routed back to lane2 with local id 1
	relayIn.enqueue(makePacket(0x02, id2, [99]).buffer);
	const got = new Uint8Array((await r2.read()).value);
	assert.equal(got[0], 0x02);
	assert.equal(streamOf(got), 1);
	assert.equal(got[5], 99);

	// Closing relay ends both lanes
	relayIn.close();
	assert.equal((await r1.read()).done, true);
	assert.equal((await r2.read()).done, true);
	assert.equal(split.ended, true);
});

test('proxyTunnel parses SOCKS/HTTP/WireGuard configs and builds safe HTTP CONNECT requests', async () => {
	const { parseProxyConfig, parseWireGuardConfig, buildHttpConnectRequest } =
		await load('src/transport/proxyTunnel.ts');

	const s5 = parseProxyConfig('socks5h://user%3A1:p%40ss@[::1]:1081');
	assert.deepEqual(s5, {
		type: 'socks5',
		host: '::1',
		port: 1081,
		username: 'user:1',
		password: 'p@ss',
	});

	const httpDefault = parseProxyConfig('http://proxy.test');
	assert.deepEqual(httpDefault, {
		type: 'http',
		host: 'proxy.test',
		port: 8080,
	});

	const s4a = parseProxyConfig('socks4a://alice@p.test:1080');
	assert.equal(s4a.type, 'socks4a');
	assert.equal(s4a.username, 'alice');

	assert.throws(() => parseProxyConfig('ftp://p.test:21'), TypeError);
	assert.throws(
		() => parseProxyConfig({ type: 'http', host: 'p.test', port: 99999 }),
		RangeError,
	);

	const priv = Buffer.alloc(32, 1).toString('base64');
	const pub = Buffer.alloc(32, 2).toString('base64');
	const wg = parseWireGuardConfig(
		`[Interface]\nPrivateKey = ${priv}\nAddress = 10.66.66.2/32, fd00::2/128\nDNS = 1.1.1.1\nMTU = 1420\n# comment\n[Peer]\nPublicKey = ${pub}\nEndpoint = wg.test:51820\nPersistentKeepalive = 25`,
	);
	assert.equal(wg.type, 'wireguard');
	assert.equal(wg.address, '10.66.66.2/32');
	assert.equal(wg.dns, '1.1.1.1');
	assert.equal(wg.mtu, 1420);
	assert.equal(wg.keepalive, 25);

	const req = new TextDecoder().decode(
		buildHttpConnectRequest(
			{
				type: 'http',
				host: 'p.test',
				port: 8080,
				username: 'u',
				password: 'p',
			},
			'2001:db8::1',
			443,
		),
	);
	assert.ok(req.startsWith('CONNECT [2001:db8::1]:443 HTTP/1.1\r\n'));
	assert.ok(req.includes('Proxy-Authorization: Basic dTpw\r\n'));
	assert.throws(
		() =>
			buildHttpConnectRequest(
				{ type: 'http', host: 'p.test', port: 8080 },
				'bad\r\nhost',
				443,
			),
		TypeError,
	);
});
