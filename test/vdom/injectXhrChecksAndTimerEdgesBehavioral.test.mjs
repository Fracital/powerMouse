import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModule(entryPoint, label) {
	const outDir = join(
		tmpdir(),
		`stomp-${label}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, `${label}.mjs`);
	await esbuild.build({
		entryPoints: [entryPoint],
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

test('xhrChecks: method normalization, forbidden methods, and header error ordering', async () => {
	const { mod, cleanup } = await loadModule(
		'src/inject/xhrChecks.ts',
		'xhrChecks',
	);
	const realm = { DOMException, TypeError };
	try {
		assert.equal(mod.checkedMethod(realm, 'GET'), 'GET');
		assert.equal(mod.checkedMethod(realm, 'POST'), 'POST');
		for (const m of ['delete', 'get', 'head', 'options', 'post', 'put']) {
			assert.equal(mod.checkedMethod(realm, m), m.toUpperCase());
		}
		assert.equal(mod.checkedMethod(realm, 'pAtCh'), 'pAtCh');

		for (const forbidden of ['connect', 'TRACE', 'Track']) {
			assert.throws(
				() => mod.checkedMethod(realm, forbidden),
				(err) => err.name === 'SecurityError',
			);
		}
		for (const bad of ['', 'GET POST', 'BAD\nMETHOD', 'A:B']) {
			assert.throws(
				() => mod.checkedMethod(realm, bad),
				(err) => err.name === 'SyntaxError',
			);
		}

		// Error ordering: arg count -> non-Latin1 -> opened -> name token -> bad value.
		assert.throws(() => mod.checkedHeader(realm, ['X-A'], false), TypeError);
		assert.throws(
			() => mod.checkedHeader(realm, ['X-A', '\u0100'], false),
			TypeError,
		);
		assert.throws(
			() => mod.checkedHeader(realm, ['X-A', 'ok'], false),
			(err) => err.name === 'InvalidStateError',
		);
		assert.throws(
			() => mod.checkedHeader(realm, ['bad name', 'ok'], true),
			(err) => err.name === 'SyntaxError',
		);
		for (const badVal of ['a\nb', 'a\rb', 'a\0b']) {
			assert.throws(
				() => mod.checkedHeader(realm, ['X-A', badVal], true),
				(err) => err.name === 'SyntaxError',
			);
		}
		assert.deepEqual(mod.checkedHeader(realm, ['X-A', ' \tval\r\n '], true), [
			'X-A',
			'val',
		]);
	} finally {
		cleanup();
	}
});

test('xhrTimer: armTimeout fires on time or grants grace when late, and timedOut checks header id', async () => {
	const origDateNow = Date.now;
	const origSetTimeout = globalThis.setTimeout;
	let fakeNow = 1000;
	const timers = [];
	Date.now = () => fakeNow;
	globalThis.setTimeout = (fn, ms) => {
		const id = timers.length + 1;
		timers.push({ id, fn, ms });
		return id;
	};
	const { mod, cleanup } = await loadModule(
		'src/inject/xhrTimer.ts',
		'xhrTimer',
	);
	try {
		// On-time firing expires immediately.
		const setIds = [];
		let expired = 0;
		mod.armTimeout(
			50,
			(id) => setIds.push(id),
			() => expired++,
		);
		assert.equal(timers[0].ms, 50);
		fakeNow = 1060; // 10ms late (<= 20ms)
		timers[0].fn();
		assert.equal(expired, 1);
		assert.equal(timers.length, 1);

		// Late firing (> 20ms) arms a 100ms grace timer before expiring.
		timers.length = 0;
		setIds.length = 0;
		expired = 0;
		fakeNow = 2000;
		mod.armTimeout(
			50,
			(id) => setIds.push(id),
			() => expired++,
		);
		fakeNow = 2080; // 30ms late (> 20ms)
		timers[0].fn();
		assert.equal(expired, 0);
		assert.equal(timers.length, 2);
		assert.equal(timers[1].ms, 100);
		timers[1].fn();
		assert.equal(expired, 1);

		// timedOut checks TIMEOUT_HEADER exact match.
		const hit = new Response('', { headers: { 'x-stomp-timeout': 'req-1' } });
		const miss = new Response('', { headers: { 'x-stomp-timeout': 'req-2' } });
		assert.equal(mod.timedOut(hit, 'req-1'), true);
		assert.equal(mod.timedOut(miss, 'req-1'), false);
	} finally {
		Date.now = origDateNow;
		globalThis.setTimeout = origSetTimeout;
		cleanup();
	}
});
