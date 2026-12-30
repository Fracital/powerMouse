import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadJarDbModule() {
	const outDir = join(
		tmpdir(),
		`stomp-jardb-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'jarDB.mjs');
	await esbuild.build({
		entryPoints: ['src/server/jarDB.ts'],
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

function makeFakePort() {
	const listeners = new Set();
	const sent = [];
	let closed = false;
	let started = false;
	return {
		sent,
		get closed() {
			return closed;
		},
		get started() {
			return started;
		},
		port: {
			start() {
				started = true;
			},
			close() {
				closed = true;
			},
			postMessage(msg) {
				sent.push(msg);
			},
			addEventListener(type, fn, opts) {
				if (type !== 'message') return;
				listeners.add(fn);
				opts?.signal?.addEventListener('abort', () => listeners.delete(fn), {
					once: true,
				});
			},
		},
		emit(data) {
			for (const fn of [...listeners]) fn({ data });
		},
	};
}

test('RemoteJar: CRUD ops, errors, jarChanged events, rebind replay, and port eviction', async () => {
	const { mod, cleanup } = await loadJarDbModule();
	try {
		const jar = new mod.RemoteJar();
		const changes = [];
		jar.onChanged = (domain) => changes.push(domain);

		const p1 = makeFakePort();
		jar.bind({ port: p1.port, alive: async () => true });
		assert.equal(p1.started, true);

		// outgoing changed notification
		jar.changed('example.com');
		assert.deepEqual(p1.sent.pop(), { jarChanged: 'example.com' });

		// incoming jarChanged and non-object message ignored
		p1.emit(null);
		p1.emit('noise');
		p1.emit({ jarChanged: 'other.example' });
		assert.deepEqual(changes, ['other.example']);

		// CRUD round-trip
		const getP = jar.get('cookies', 'k1');
		const getCall = p1.sent.pop();
		assert.equal(getCall.op, 'get');
		assert.deepEqual(getCall.args, ['cookies', 'k1']);
		p1.emit({ jar: getCall.jar, result: { value: 'v1' } });
		assert.deepEqual(await getP, { value: 'v1' });

		const putP = jar.put('cookies', { v: 2 });
		const putCall = p1.sent.pop();
		assert.deepEqual(putCall.args, ['cookies', { v: 2 }]);
		p1.emit({ jar: putCall.jar, result: 'ok' });
		assert.equal(await putP, 'ok');

		const putKeyP = jar.put('states', 'granted', 'site:geo');
		const putKeyCall = p1.sent.pop();
		assert.deepEqual(putKeyCall.args, ['states', 'granted', 'site:geo']);
		p1.emit({ jar: putKeyCall.jar, result: 'site:geo' });
		assert.equal(await putKeyP, 'site:geo');

		const errP = jar.delete('cookies', 'bad');
		const errCall = p1.sent.pop();
		p1.emit({ jar: errCall.jar, error: 'boom' });
		await assert.rejects(() => errP, /boom/);

		const allP = jar.getAll('cookies');
		const allCall = p1.sent.pop();
		assert.equal(allCall.op, 'getAll');
		p1.emit({ jar: allCall.jar, result: [1, 2] });
		assert.deepEqual(await allP, [1, 2]);

		const keysP = jar.getAllKeys('cookies');
		const keysCall = p1.sent.pop();
		assert.equal(keysCall.op, 'getAllKeys');
		p1.emit({ jar: keysCall.jar, result: ['a'] });
		assert.deepEqual(await keysP, ['a']);

		const idxP = jar.getAllFromIndex('cookies', 'host', 'example.com');
		const idxCall = p1.sent.pop();
		assert.equal(idxCall.op, 'getAllFromIndex');
		p1.emit({ jar: idxCall.jar, result: ['row'] });
		assert.deepEqual(await idxP, ['row']);

		const clrP = jar.clear('cookies');
		const clrCall = p1.sent.pop();
		assert.equal(clrCall.op, 'clear');
		p1.emit({ jar: clrCall.jar, result: undefined });
		assert.equal(await clrP, undefined);

		// pending call is replayed on a newly bound port
		const pendingP = jar.get('cookies', 'retry');
		const p2 = makeFakePort();
		jar.bind({ port: p2.port, alive: async () => true });
		assert.equal(p2.sent.length, 1);
		assert.equal(p2.sent[0].op, 'get');
		assert.deepEqual(p2.sent[0].args, ['cookies', 'retry']);
		p2.emit({ jar: p2.sent[0].jar, result: 'replayed' });
		assert.equal(await pendingP, 'replayed');

		// binding past JAR_PORTS_KEPT (16) evicts and closes the oldest port
		for (let i = 0; i < 15; i++) {
			jar.bind({ port: makeFakePort().port, alive: async () => true });
		}
		assert.equal(p1.closed, true);
	} finally {
		cleanup();
	}
});

test('RemoteJar: fails over from dead newest port to live older port', async () => {
	const { mod, cleanup } = await loadJarDbModule();
	try {
		const jar = new mod.RemoteJar();
		const older = makeFakePort();
		const newer = makeFakePort();
		let newerAlive = true;

		jar.bind({ port: older.port, alive: async () => true });
		jar.bind({ port: newer.port, alive: async () => newerAlive });

		// newest port dies before answering
		newerAlive = false;
		const req = jar.get('cookies', 'failover');
		assert.equal(newer.sent.length, 1);
		assert.equal(older.sent.length, 0);

		// wait past JAR_CHECK_MS for failover check
		await new Promise((resolve) => setTimeout(resolve, mod.JAR_CHECK_MS + 100));
		assert.equal(newer.closed, true);
		assert.equal(older.sent.length, 1);
		older.emit({ jar: older.sent[0].jar, result: 'from-older' });
		assert.equal(await req, 'from-older');
	} finally {
		cleanup();
	}
});
