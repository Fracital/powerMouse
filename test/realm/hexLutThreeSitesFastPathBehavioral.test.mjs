import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-hexlut3-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export { readyBundleDigest } from './src/readyStateWire.ts';
				`,
				resolveDir: process.cwd(),
				loader: 'ts',
			},
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: outFile,
			logLevel: 'silent',
		});
		const mod = await import(pathToFileURL(outFile).href);
		return { mod, dir };
	} catch (error) {
		fs.rmSync(dir, { recursive: true, force: true });
		throw error;
	}
}

test('readyBundleDigest matches Node SHA-256 hex output with HEX_LUT', async () => {
	const { mod, dir } = await loadModules();
	try {
		const snap = new TextEncoder().encode('snapshot-bytes-0123');
		const state = new TextEncoder().encode('state-bytes-abcd');
		const joined = new Uint8Array(snap.length + 1 + state.length);
		joined.set(snap, 0);
		joined[snap.length] = 0;
		joined.set(state, snap.length + 1);
		const ref = Buffer.from(
			await crypto.subtle.digest('SHA-256', joined),
		).toString('hex');
		const got = await mod.readyBundleDigest(snap, state);
		assert.equal(got, ref);
		assert.match(got, /^[0-9a-f]{64}$/);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
