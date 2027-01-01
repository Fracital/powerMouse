import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadSocketPool() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { WebSocketGate } from './src/transport/socketPool.ts';`,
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

test('WebSocketGate releases handshake lock when closed() runs before connected()', async () => {
	const { WebSocketGate } = await loadSocketPool();
	const gate = new WebSocketGate(2);
	const target = new URL('wss://example.com/ws');

	const p1 = await gate.admit(target);
	assert.ok(p1);

	let p2Resolved = false;
	const p2Promise = gate.admit(target).then((pass) => {
		p2Resolved = true;
		return pass;
	});

	// p2 waits behind p1's handshake lock
	await new Promise((r) => setImmediate(r));
	assert.equal(p2Resolved, false);

	// Closing p1 before connected() must release both open count and lock
	p1.closed();
	const p2 = await p2Promise;
	assert.ok(p2);
	assert.equal(p2Resolved, true);

	// Calling connected() after closed() is a harmless no-op
	p1.connected();
	p2.connected();
	p2.closed();

	// Gate still allows up to its full limit afterwards
	const a = await gate.admit(new URL('wss://one.example/ws'));
	const b = await gate.admit(new URL('wss://two.example/ws'));
	const c = await gate.admit(new URL('wss://three.example/ws'));
	assert.ok(a && b);
	assert.equal(c, null);
	a.closed();
	b.closed();
});
