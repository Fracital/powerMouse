import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadCn() {
	const outDir = join(tmpdir(), `stomp-rtc-cn-${process.pid}-${Date.now()}`);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'cn.mjs');
	await esbuild.build({
		entryPoints: ['src/rtc/cn.ts'],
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

test('parseNoise decodes RFC 3389 level/reflections and rejects empty payload (E1023)', async () => {
	const { mod, cleanup } = await loadCn();
	try {
		const { parseNoise } = mod;
		assert.equal(parseNoise(new Uint8Array(0)), null);

		const desc = parseNoise(new Uint8Array([0x80 | 40, 127, 191, 63]));
		assert.equal(desc.level, 40);
		assert.deepEqual(desc.reflections, [0, 0.5, -0.5]);

		// Caps reflection order at 12
		const longPayload = new Uint8Array(20).fill(127);
		longPayload[0] = 55;
		const capped = parseNoise(longPayload);
		assert.equal(capped.level, 55);
		assert.equal(capped.reflections.length, 12);
	} finally {
		cleanup();
	}
});

test('ComfortNoise activates on update, generates finite bounded samples, and resets on stop (E1023)', async () => {
	const { mod, cleanup } = await loadCn();
	try {
		const { parseNoise, ComfortNoise } = mod;
		const cn = new ComfortNoise(16000);
		assert.equal(cn.active, false);

		const silent = cn.make(160);
		assert.equal(silent.length, 160);
		assert.ok(silent.every((s) => s === 0));

		const desc = parseNoise(new Uint8Array([40, 127, 140]));
		cn.update(desc);
		assert.equal(cn.active, true);

		const samples = cn.make(160);
		assert.equal(samples.length, 160);
		let nonzero = 0;
		for (let i = 0; i < samples.length; i++) {
			assert.ok(Number.isFinite(samples[i]));
			assert.ok(samples[i] >= -1 && samples[i] <= 1);
			if (samples[i] !== 0) nonzero++;
		}
		assert.ok(nonzero > 0);

		cn.stop();
		assert.equal(cn.active, false);
		assert.ok(cn.make(160).every((s) => s === 0));
	} finally {
		cleanup();
	}
});
