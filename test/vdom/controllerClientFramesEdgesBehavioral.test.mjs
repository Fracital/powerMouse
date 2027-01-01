import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadClientFrames() {
	const outDir = join(
		tmpdir(),
		`stomp-client-frames-edges-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'clientFrames.mjs');
	await esbuild.build({
		entryPoints: ['src/controller/clientFrames.ts'],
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

function makeFrame(id, isConnected = true) {
	return { id, element: { isConnected } };
}

test('ClientFrames: enforces LIMIT (1024) on clients and silent sets and uses Set fast path when frames > 4', async () => {
	const { mod, cleanup } = await loadClientFrames();
	try {
		const frames = Array.from({ length: 6 }, (_, i) => makeFrame(`f${i}`));
		const cf = new mod.ClientFrames(
			() => frames,
			async () => [],
		);

		for (let i = 0; i < 1030; i++) {
			cf.attribute(`c-${i}`, frames[i % frames.length]);
		}
		assert.equal(cf.sizes.clients, 1024);
		assert.equal(cf.frame('c-0'), null);
		assert.equal(cf.frame('c-1029'), frames[1029 % frames.length]);

		// Dropping a frame removes its clients on the next attribute() prune (>4 frames Set path).
		const dropped = frames.pop();
		cf.attribute('c-after-drop', frames[0]);
		assert.equal(cf.frame('c-1029'), frames[1029 % 6]);
		for (let i = 1024; i < 1030; i++) {
			if (i % 6 === 5) assert.equal(cf.frame(`c-${i}`), null);
			else assert.notEqual(cf.frame(`c-${i}`), dropped);
		}

		for (let i = 0; i < 1030; i++) {
			cf.silence(`s-${i}`);
		}
		assert.equal(cf.sizes.silent, 1024);
		assert.equal(cf.silent('s-0'), false);
		assert.equal(cf.silent('s-1029'), true);
	} finally {
		cleanup();
	}
});

test('ClientFrames: recovers from sync throw, rejected promise, and non-array gone() results', async () => {
	const { mod, cleanup } = await loadClientFrames();
	try {
		const f1 = makeFrame('f1');
		const frames = [f1];
		let mode = 'throw';
		let calls = 0;
		const cf = new mod.ClientFrames(
			() => frames,
			(ids) => {
				calls++;
				if (mode === 'throw') throw new Error('sync boom');
				if (mode === 'reject') return Promise.reject(new Error('async boom'));
				if (mode === 'non-array') return Promise.resolve(null);
				return Promise.resolve(ids.filter((id) => id === 'c-0'));
			},
		);

		// First batch of 16 hits sync throw; must reset #asking so next batch runs.
		for (let i = 0; i < 16; i++) cf.attribute(`c-${i}`, f1);
		assert.equal(calls, 1);

		// Repeating same frame does not advance #added or trigger gone().
		for (let i = 0; i < 20; i++) cf.attribute('c-0', f1);
		assert.equal(calls, 1);

		// Second batch hits async rejection.
		mode = 'reject';
		for (let i = 16; i < 32; i++) cf.attribute(`c-${i}`, f1);
		assert.equal(calls, 2);
		await new Promise((r) => setTimeout(r, 10));

		// Third batch receives non-array; ignores cleanly.
		mode = 'non-array';
		for (let i = 32; i < 48; i++) cf.attribute(`c-${i}`, f1);
		assert.equal(calls, 3);
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(cf.frame('c-0'), f1);

		// Fourth batch removes c-0.
		mode = 'ok';
		for (let i = 48; i < 64; i++) cf.attribute(`c-${i}`, f1);
		assert.equal(calls, 4);
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(cf.frame('c-0'), null);
	} finally {
		cleanup();
	}
});

test('ClientFrames: owner fallback skips disconnected client frame and silence dedupes', async () => {
	const { mod, cleanup } = await loadClientFrames();
	try {
		const dead = makeFrame('dead', false);
		const live = makeFrame('live', true);
		const frames = [dead, live];
		const cf = new mod.ClientFrames(
			() => frames,
			async () => [],
		);

		cf.attribute('child', dead);
		cf.attribute('owner', live);
		assert.equal(cf.frame('child', 'owner'), live);
		// Disconnected client entry was purged during lookup.
		assert.equal(cf.sizes.clients, 1);

		cf.silence('dup');
		cf.silence('dup');
		assert.equal(cf.sizes.silent, 1);
		assert.equal(cf.silent('dup'), true);
	} finally {
		cleanup();
	}
});
