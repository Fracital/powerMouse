import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadFetch() {
	const dir = mkdtempSync(join(tmpdir(), 'stomp-fetch-'));
	const out = join(dir, 'fetch.mjs');
	const cwd = process.cwd();
	await build({
		stdin: {
			contents: `export { materializeReadableStream } from ${JSON.stringify(join(cwd, 'src/inject/modules/Fetch.ts'))};`,
			resolveDir: cwd,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
	});
	const mod = await import(pathToFileURL(out).href);
	return {
		mod,
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	};
}

test('materializeReadableStream releases reader lock when cross-realm read throws', async () => {
	const { mod, cleanup } = await loadFetch();
	try {
		let released = false;
		const crossRealmStream = {
			locked: false,
			getReader() {
				return {
					async read() {
						throw new Error('stream failed');
					},
					releaseLock() {
						released = true;
					},
				};
			},
		};
		await assert.rejects(
			() => mod.materializeReadableStream(crossRealmStream),
			/stream failed/,
		);
		assert.equal(released, true);
	} finally {
		cleanup();
	}
});
