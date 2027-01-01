import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tmpDir;
let mod;

before(async () => {
	tmpDir = mkdtempSync(join(tmpdir(), 'stomp-playout-p869-'));
	const out = join(tmpDir, 'playout.mjs');
	await esbuild.build({
		entryPoints: ['src/rtc/playout.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		outfile: out,
	});
	mod = await import(pathToFileURL(out).href);
});

after(() => {
	if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

it('Playout preserves ordering, duplicate/maxMs drops, clock-jump reset, and incremental heldMs', () => {
	const discarded = [];
	const p = new mod.Playout({
		rate: 48,
		initialMs: 60,
		maxMs: 100,
		discard: (v) => discarded.push(v),
	});
	const frameUnits = 48 * 20;

	// Push 6 frames (120ms > maxMs=100ms): oldest frame 0 should be dropped.
	for (let i = 0; i < 6; i++) {
		p.push(i * frameUnits, frameUnits, i, i * 20);
	}
	assert.equal(p.held, 5);
	assert.equal(p.stats.dropped, 1);
	assert.deepEqual(discarded, [0]);

	// Duplicate frame is discarded.
	p.push(2 * frameUnits, frameUnits, 999, 120);
	assert.equal(p.held, 5);
	assert.deepEqual(discarded, [0, 999]);

	// Reordered frame 7 before 6 is inserted in order.
	p.push(7 * frameUnits, frameUnits, 7, 140);
	p.push(6 * frameUnits, frameUnits, 6, 150);
	assert.equal(p.stats.dropped, 3); // frames 1 and 2 dropped to keep maxMs=100ms

	// decide() updates heldMs accurately and take() decrements held.
	const op = p.decide(150, 0, null, 0);
	assert.equal(op, 'normal');
	assert.equal(p.stats.heldMs, 100);
	assert.equal(p.take(), 3);
	assert.equal(p.held, 4);

	// Large 200-packet stream keeps history/arrivals compacted and stats consistent.
	for (let i = 8; i < 208; i++) {
		const jitter = (i * 7) % 35;
		const now = i * 20 + jitter;
		const idx = i % 15 === 6 ? i + 1 : i % 15 === 7 ? i - 1 : i;
		p.push(idx * frameUnits, frameUnits, idx, now);
		const d = p.decide(now, 0, null, 0);
		if (d !== 'expand') p.take();
	}
	assert.ok(p.stats.played > 150);
	assert.ok(p.stats.targetMs >= 20 && p.stats.targetMs <= 80);

	// Clock jump discards old held frames and restarts with the new frame.
	p.push(10_000_000, frameUnits, 7777, 10_000);
	assert.equal(p.held, 1);
	p.clear();
	assert.equal(p.held, 0);
	assert.equal(p.decide(10_020, 0, null, 0), 'expand');
	assert.equal(p.stats.heldMs, 0);
});
