import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const built = await esbuild.build({
	entryPoints: [`${root}src/transport/socketPool.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { WebSocketGate } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}#ws-gate-w792`
);

test('WebSocketGate enforces concurrency limit and frees slots on closed()', async () => {
	const gate = new WebSocketGate(2);
	const u1 = new URL('wss://a.example/ws');
	const u2 = new URL('wss://b.example/ws');
	const u3 = new URL('wss://c.example/ws');

	const p1 = await gate.admit(u1);
	const p2 = await gate.admit(u2);
	assert.ok(p1);
	assert.ok(p2);
	assert.equal(await gate.admit(u3), null);

	p1.connected();
	p2.connected();
	p1.closed();
	p1.closed();

	const p3 = await gate.admit(u3);
	assert.ok(p3);
	p3.connected();
	assert.equal(await gate.admit(u1), null);

	p2.closed();
	p3.closed();
});

test('WebSocketGate serializes concurrent handshakes to the same host and port', async () => {
	const gate = new WebSocketGate(4);
	const url = new URL('wss://same.example/socket');
	const other = new URL('wss://other.example/socket');

	const p1 = await gate.admit(url);
	assert.ok(p1);

	let secondAdmitted = false;
	const p2Promise = gate.admit(url).then((pass) => {
		secondAdmitted = true;
		return pass;
	});

	const pOther = await gate.admit(other);
	assert.ok(pOther);
	pOther.connected();
	await Promise.resolve();
	assert.equal(secondAdmitted, false);

	p1.connected();
	const p2 = await p2Promise;
	assert.ok(p2);
	assert.equal(secondAdmitted, true);

	p2.connected();
	p1.closed();
	p2.closed();
	pOther.closed();
});
