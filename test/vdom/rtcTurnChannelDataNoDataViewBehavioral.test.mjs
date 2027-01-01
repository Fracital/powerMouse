import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadTurn() {
	const outDir = join(
		tmpdir(),
		`stomp-rtc-turn-nodv-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'turn.mjs');
	await esbuild.build({
		entryPoints: ['src/rtc/turn.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

function makeStunSuccess(type, id, attrs = []) {
	let bodyLen = 0;
	for (const [, val] of attrs) bodyLen += 4 + ((val.length + 3) & ~3);
	const out = new Uint8Array(20 + bodyLen);
	const view = new DataView(out.buffer);
	view.setUint16(0, type);
	view.setUint16(2, bodyLen);
	view.setUint32(4, 0x2112a442);
	out.set(id, 8);
	let at = 20;
	for (const [attrType, val] of attrs) {
		view.setUint16(at, attrType);
		view.setUint16(at + 2, val.length);
		out.set(val, at + 4);
		at += 4 + ((val.length + 3) & ~3);
	}
	return out;
}

function xorAddrAttr(ip, port) {
	const out = new Uint8Array(8);
	out[1] = 1;
	const xPort = port ^ 0x2112;
	out[2] = (xPort >>> 8) & 0xff;
	out[3] = xPort & 0xff;
	const parts = ip.split('.').map(Number);
	const cookie = [0x21, 0x12, 0xa4, 0x42];
	for (let i = 0; i < 4; i++) out[4 + i] = parts[i] ^ cookie[i];
	return out;
}

test('TurnAllocation encodes and decodes ChannelData without DataView across UDP and framed TCP (P706/P707)', async () => {
	const { mod, cleanup } = await loadTurn();
	try {
		const { TurnAllocation } = mod;
		for (const framed of [false, true]) {
			const sent = [];
			const received = [];
			let resolveAllocated;
			const allocated = new Promise((resolve) => {
				resolveAllocated = resolve;
			});
			const holder = { client: null };
			const stream = {
				send(bytes) {
					sent.push(bytes.slice());
					const view = new DataView(
						bytes.buffer,
						bytes.byteOffset,
						bytes.byteLength,
					);
					const msgType = view.getUint16(0);
					const id = bytes.slice(8, 20);
					if (msgType === 0x0003) {
						queueMicrotask(() =>
							holder.client.receive(
								makeStunSuccess(0x0103, id, [
									[0x0016, xorAddrAttr('198.51.100.1', 50000)],
									[0x000d, new Uint8Array([0, 0, 0, 60])],
								]),
							),
						);
					} else if (msgType === 0x0009) {
						queueMicrotask(() =>
							holder.client.receive(makeStunSuccess(0x0109, id)),
						);
					}
				},
				close() {},
			};

			holder.client = new TurnAllocation({
				stream,
				framed,
				username: 'u',
				credential: 'p',
				onAllocated: (relayed) => resolveAllocated(relayed),
				onFailed: (reason) => {
					throw new Error(`unexpected TURN failure: ${reason}`);
				},
				onData: (peer, data) => received.push({ peer, data: data.slice() }),
			});
			const { client } = holder;

			try {
				assert.deepEqual(await allocated, {
					address: '198.51.100.1',
					port: 50000,
				});

				// First send queues and triggers ChannelBind (channel 0x4000)
				const payload = new Uint8Array([1, 2, 3, 4, 5]);
				client.send('203.0.113.9:3478', payload);
				await new Promise((resolve) => setTimeout(resolve, 10));

				const chFrame = sent.find((b) => (b[0] & 0xc0) === 0x40);
				assert.ok(chFrame);
				const ch = (chFrame[0] << 8) | chFrame[1];
				const len = (chFrame[2] << 8) | chFrame[3];
				assert.equal(ch, 0x4000);
				assert.equal(len, 5);
				assert.equal(chFrame.length, framed ? 12 : 9);
				assert.deepEqual([...chFrame.subarray(4, 9)], [1, 2, 3, 4, 5]);

				// Receive ChannelData back
				client.receive(chFrame);
				assert.equal(received.length, 1);
				assert.equal(received[0].peer, '203.0.113.9:3478');
				assert.deepEqual([...received[0].data], [1, 2, 3, 4, 5]);
			} finally {
				client.close();
			}
		}
	} finally {
		cleanup();
	}
});
