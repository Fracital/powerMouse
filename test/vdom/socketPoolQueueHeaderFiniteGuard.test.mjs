import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadModules() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-pool-finite-'));
	const poolOut = path.join(dir, 'pool.mjs');
	const rqOut = path.join(dir, 'rq.mjs');
	await Promise.all([
		build({
			entryPoints: ['src/transport/socketPool.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: poolOut,
			logLevel: 'silent',
		}),
		build({
			entryPoints: ['src/transport/requestQueue.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: rqOut,
			logLevel: 'silent',
		}),
	]);
	const [pool, rq] = await Promise.all([
		import(pathToFileURL(poolOut).href),
		import(pathToFileURL(rqOut).href),
	]);
	return {
		pool,
		rq,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('socketPool fieldsOf rejects Infinity and NaN urgency/asked', async () => {
	const { pool, rq, cleanup } = await loadModules();
	try {
		const url = new URL('https://example.com/');
		const res = pool.fieldsOf(url, [
			[rq.REQUEST_QUEUE, 'Infinity credentialed req1 Infinity image'],
		]);
		assert.equal(res.urgency, 0);
		assert.equal(Number.isFinite(res.asked), true);
		assert.equal(res.asked > 0, true);
		assert.equal(res.image, true);

		const resNeg = pool.fieldsOf(url, [
			[rq.REQUEST_QUEUE, '-Infinity anonymous req2 -50'],
		]);
		assert.equal(resNeg.urgency, 0);
		assert.equal(resNeg.asked > 0, true);

		const resOk = pool.fieldsOf(url, [
			[rq.REQUEST_QUEUE, '2 credentialed req3 12345'],
		]);
		assert.equal(resOk.urgency, 2);
		assert.equal(resOk.asked, 12345);
	} finally {
		await cleanup();
	}
});
