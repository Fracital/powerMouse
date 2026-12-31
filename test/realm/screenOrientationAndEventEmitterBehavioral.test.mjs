import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w526-beh-'));
	const out = path.join(dir, 'web.mjs');
	await build({
		entryPoints: ['src/realm/mdnWebPlatform.ts'],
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

test('VirtualScreenOrientation updates angles across all orientations and dispatches to handleEvent listeners', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const orient = new mod.VirtualScreenOrientation();
		assert.equal(orient.type, 'landscape-primary');
		assert.equal(orient.angle, 0);

		const seen = [];
		const objListener = {
			handleEvent(ev) {
				seen.push(['obj', ev.target.type, ev.target.angle]);
			},
		};
		orient.addEventListener('change', objListener);
		orient.onchange = (ev) => {
			seen.push(['prop', ev.target.type, ev.target.angle]);
		};

		await orient.lock('portrait-primary');
		await orient.lock('landscape-secondary');
		await orient.lock('portrait-secondary');
		await orient.lock('landscape-primary');

		assert.deepEqual(seen, [
			['prop', 'portrait-primary', 90],
			['obj', 'portrait-primary', 90],
			['prop', 'landscape-secondary', 180],
			['obj', 'landscape-secondary', 180],
			['prop', 'portrait-secondary', 270],
			['obj', 'portrait-secondary', 270],
			['prop', 'landscape-primary', 0],
			['obj', 'landscape-primary', 0],
		]);

		// Generic lock values are no-ops and do not emit change.
		const countBefore = seen.length;
		for (const g of ['landscape', 'portrait', 'any', 'natural']) {
			await orient.lock(g);
		}
		assert.equal(seen.length, countBefore);
		orient.unlock();

		// Invalid lock value rejects with NotSupportedError VirtualDOMException.
		await assert.rejects(
			() => orient.lock('upside-down'),
			(err) =>
				err instanceof mod.VirtualDOMException &&
				err.name === 'NotSupportedError',
		);

		orient.removeEventListener('change', objListener);
		await orient.lock('portrait-primary');
		assert.equal(seen.length, countBefore + 1);
		assert.equal(seen[seen.length - 1][0], 'prop');
	} finally {
		await cleanup();
	}
});

test('VirtualDOMException maps legacy codes and guards inherited Object.prototype names', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const def = new mod.VirtualDOMException();
		assert.equal(def.name, 'Error');
		assert.equal(def.message, '');
		assert.equal(def.code, 0);

		const dc = new mod.VirtualDOMException('no clone', 'DataCloneError');
		assert.equal(dc.name, 'DataCloneError');
		assert.equal(dc.message, 'no clone');
		assert.equal(dc.code, 25);

		const protoName = new mod.VirtualDOMException('x', 'toString');
		assert.equal(protoName.code, 0);
	} finally {
		await cleanup();
	}
});
