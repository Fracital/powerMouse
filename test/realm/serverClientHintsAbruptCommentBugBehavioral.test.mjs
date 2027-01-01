import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-ch-comment-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export { metaHints } from './src/server/clientHints.ts';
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

test('metaHints closes abrupt empty comments (<!-->, <!--->) and bang closes (--!>) without swallowing Accept-CH', async () => {
	const { mod, dir } = await loadModules();
	try {
		const meta = '<meta http-equiv="Accept-CH" content="Sec-CH-UA-Model">';

		for (const comment of ['<!-->', '<!--->', '<!--x--!>']) {
			assert.deepEqual(mod.metaHints(`${comment}${meta}`).accept, [
				'sec-ch-ua-model',
			]);
			assert.deepEqual(mod.metaHints(`<head>${comment}${meta}</head>`).accept, [
				'sec-ch-ua-model',
			]);
		}

		// Normal comments still hide inner meta tags.
		assert.deepEqual(mod.metaHints(`<!-- ${meta} -->`).accept, []);
		assert.deepEqual(mod.metaHints(`<!-- ${meta} -->${meta}`).accept, [
			'sec-ch-ua-model',
		]);

		// Unclosed comment still hides trailing meta tags.
		assert.deepEqual(mod.metaHints(`<!-- ${meta}`).accept, []);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
