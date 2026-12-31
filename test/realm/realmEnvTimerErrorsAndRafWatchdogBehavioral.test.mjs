import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w515-beh-'));
	const out = path.join(dir, 'env.mjs');
	await build({
		entryPoints: ['src/realm/environment.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(out).href);
	return {
		mod,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('RealmEnvironment isolates timer/microtask errors, truncates messages, and caps logs at 20', async () => {
	const { mod, cleanup } = await loadMod();
	const origError = globalThis.console.error;
	const logged = [];
	try {
		globalThis.console.error = (msg) => {
			logged.push(String(msg));
		};
		const env = new mod.RealmEnvironment({ url: 'https://app.example/' });

		const longMsg = 'x'.repeat(700);
		env.setTimeout(() => {
			throw new Error(longMsg);
		}, 0);
		env.queueMicrotask(() => {
			throw 'micro-boom';
		});

		let intervalRuns = 0;
		const iid = env.setInterval(() => {
			intervalRuns++;
			if (intervalRuns === 1) throw { message: 'interval-obj' };
			env.clearInterval(iid);
		}, 1);

		await new Promise((r) => setTimeout(r, 30));
		assert.ok(logged.some((m) => m.startsWith('[realm:setTimeout] ')));
		assert.ok(logged.some((m) => m === '[realm:queueMicrotask] micro-boom'));
		assert.ok(logged.some((m) => m === '[realm:setInterval] interval-obj'));

		const longLog = logged.find((m) => m.startsWith('[realm:setTimeout] '));
		assert.equal(longLog.length, '[realm:setTimeout] '.length + 512);

		// Emit more errors to verify the 20-entry diagnostic cap.
		for (let i = 0; i < 25; i++) {
			env.queueMicrotask(() => {
				throw new Error(`cap-${i}`);
			});
		}
		await new Promise((r) => setTimeout(r, 15));
		assert.equal(logged.length, 20);

		// Throwing console.error must not break timer isolation.
		const envThrowLog = new mod.RealmEnvironment({
			url: 'https://app.example/',
		});
		globalThis.console.error = () => {
			throw new Error('logger broken');
		};
		let ranAfter = false;
		envThrowLog.setTimeout(() => {
			throw new Error('ignored');
		}, 0);
		envThrowLog.setTimeout(() => {
			ranAfter = true;
		}, 5);
		await new Promise((r) => setTimeout(r, 25));
		assert.equal(ranAfter, true);

		env.dispose();
		envThrowLog.dispose();
	} finally {
		globalThis.console.error = origError;
		await cleanup();
	}
});

test('RealmEnvironment worker rAF watchdog falls back on stall and recovers when probe fires', async () => {
	const { mod, cleanup } = await loadMod();
	const origRaf = globalThis.requestAnimationFrame;
	const origCancelRaf = globalThis.cancelAnimationFrame;
	try {
		let nextHandle = 1;
		const scheduled = new Map();
		const cancelled = [];

		globalThis.requestAnimationFrame = (cb) => {
			const id = nextHandle++;
			scheduled.set(id, cb);
			return id;
		};
		globalThis.cancelAnimationFrame = (id) => {
			cancelled.push(id);
			scheduled.delete(id);
		};

		const env = new mod.RealmEnvironment({ url: 'https://app.example/' });

		const seen = [];
		env.requestAnimationFrame(() => {
			throw new Error('isolated raf error');
		});
		env.requestAnimationFrame((ts) => {
			seen.push(ts);
		});
		assert.equal(scheduled.size, 1);

		// Let the 50ms watchdog fire without invoking the native rAF callback.
		await new Promise((r) => setTimeout(r, 85));
		assert.equal(seen.length, 1);
		assert.equal(typeof seen[0], 'number');
		assert.ok(cancelled.includes(1));

		// Recovery probe (handle 2) should be armed.
		assert.equal(scheduled.size, 1);
		const [[probeId, probeCb]] = scheduled.entries();
		assert.equal(probeId, 2);

		// While stalled, another rAF uses the timer fallback without adding native rAF.
		let fallbackFired = false;
		env.requestAnimationFrame(() => {
			fallbackFired = true;
		});
		await new Promise((r) => setTimeout(r, 30));
		assert.equal(fallbackFired, true);
		assert.equal(scheduled.size, 1);

		// Fire recovery probe -> clears stalled state so next rAF uses native again.
		scheduled.delete(probeId);
		probeCb(100);
		let recoveredTs = null;
		env.requestAnimationFrame((ts) => {
			recoveredTs = ts;
		});
		assert.equal(scheduled.size, 1);
		const [[nativeId, nativeCb]] = scheduled.entries();
		scheduled.delete(nativeId);
		nativeCb(250);
		assert.equal(recoveredTs, 250);

		// Pending probe is cancelled cleanly on dispose.
		env.requestAnimationFrame(() => {});
		const pendingBeforeDispose = Array.from(scheduled.keys());
		assert.equal(pendingBeforeDispose.length, 1);
		env.dispose();
		assert.ok(cancelled.includes(pendingBeforeDispose[0]));
	} finally {
		if (origRaf === undefined) {
			delete globalThis.requestAnimationFrame;
		} else {
			globalThis.requestAnimationFrame = origRaf;
		}
		if (origCancelRaf === undefined) {
			delete globalThis.cancelAnimationFrame;
		} else {
			globalThis.cancelAnimationFrame = origCancelRaf;
		}
		await cleanup();
	}
});
