import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let WorkerPool;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-worker-pool-fixes-'));
	const outFile = join(tempDir, 'workerPool.mjs');
	await esbuild.build({
		stdin: {
			contents: `export { WorkerPool } from './src/vdom/WorkerPool.ts';`,
			resolveDir: resolve(dirname(fileURLToPath(import.meta.url)), '../..'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		mainFields: ['module', 'main'],
		outfile: outFile,
	});
	const mod = await import(pathToFileURL(outFile).href);
	WorkerPool = mod.WorkerPool;
});

after(() => {
	if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

test('WorkerPool.evictDeadSlot disconnects channels, clears freeze timers, and detaches from parent', () => {
	const pool = new WorkerPool({ freezeAfterMs: 60_000 });
	try {
		const parent = pool.acquire('parent', 'https://a.example');
		const child = pool.spawnChildFrame('parent', 'child', 'https://b.example');
		assert.equal(pool.activeChannelCount, 1);
		assert.equal(pool.getChildFrames('parent').length, 1);

		const siblingDeaths = [];
		pool.addSlotDeathListener('child', (err) => siblingDeaths.push(err));
		child.background();

		assert.equal(pool.evictDeadSlot('child', new Error('boom')), true);
		assert.equal(pool.activeChannelCount, 0);
		assert.equal(pool.getChildFrames('parent').length, 0);
		assert.equal(child.state, 'DISPOSED');
		assert.equal(parent.state, 'ACTIVE');
		assert.equal(siblingDeaths.length, 0);
	} finally {
		pool.dispose();
	}
});
