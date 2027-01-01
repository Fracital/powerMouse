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

test('WebSocketGate unblocks a 3-waiter chain when closed before connected', async () => {
	const { WebSocketGate } = await loadSocketPool();
	const gate = new WebSocketGate(3);
	const key = 'chain.example:443';

	const p1 = gate.admitTo(key);
	const p2 = gate.admitTo(key);
	const p3 = gate.admitTo(key);

	// All 3 slots are occupied even while p2 and p3 wait on the endpoint lock
	assert.equal(await gate.admitTo('other.example:443'), null);

	const pass1 = await p1;
	assert.ok(pass1);

	let p2Resolved = false;
	let p3Resolved = false;
	p2.then(() => {
		p2Resolved = true;
	});
	p3.then(() => {
		p3Resolved = true;
	});

	await Promise.resolve();
	assert.equal(p2Resolved, false);
	assert.equal(p3Resolved, false);

	// Close pass1 without calling connected(): releases slot and wakes p2 only
	pass1.closed();
	const pass2 = await p2;
	assert.ok(pass2);
	assert.equal(p2Resolved, true);
	await Promise.resolve();
	assert.equal(p3Resolved, false);

	// Close pass2 without calling connected(): releases slot and wakes p3
	pass2.closed();
	const pass3 = await p3;
	assert.ok(pass3);
	assert.equal(p3Resolved, true);

	// Close pass3 without calling connected(): all 3 slots are free again
	pass3.closed();

	const fresh1 = await gate.admitTo(key);
	const fresh2 = await gate.admitTo('second.example:443');
	const fresh3 = await gate.admitTo('third.example:443');
	assert.ok(fresh1);
	assert.ok(fresh2);
	assert.ok(fresh3);
	assert.equal(await gate.admitTo('fourth.example:443'), null);

	fresh1.closed();
	fresh2.closed();
	fresh3.closed();
});

test('WebSocketGate double-close and double-connected preserve exact slot accounting', async () => {
	const { WebSocketGate } = await loadSocketPool();
	const gate = new WebSocketGate(1);

	const first = await gate.admitTo('a.example:443');
	assert.ok(first);
	assert.equal(await gate.admitTo('b.example:443'), null);

	// Double close (and connected calls after close) must only decrement #open once
	first.closed();
	first.closed();
	first.connected();
	first.connected();

	const second = await gate.admitTo('b.example:443');
	assert.ok(second);
	// If #open had underflowed to -1, this second concurrent admit would succeed
	assert.equal(await gate.admitTo('c.example:443'), null);

	second.connected();
	second.closed();
	second.closed();

	// Same check on a 2-slot gate where two waiters share one endpoint
	const gate2 = new WebSocketGate(2);
	const w1 = await gate2.admitTo('same.example:443');
	const w2Promise = gate2.admitTo('same.example:443');
	w1.connected();
	w1.connected();
	const w2 = await w2Promise;
	assert.ok(w2);
	w1.closed();
	w1.closed();
	w2.closed();
	w2.closed();

	const s1 = await gate2.admitTo('d.example:443');
	const s2 = await gate2.admitTo('e.example:443');
	assert.ok(s1);
	assert.ok(s2);
	assert.equal(await gate2.admitTo('f.example:443'), null);
	s1.closed();
	s2.closed();
});
