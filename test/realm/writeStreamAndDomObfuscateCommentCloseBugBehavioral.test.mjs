import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-ws-domobf-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export { obfuscateHTMLTags } from './src/domObfuscate.ts';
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

test('domObfuscate obfuscateHTMLTags closes abrupt comments (<!-->, <!--->) and bang closes (--!>)', async () => {
	const { mod, dir } = await loadModules();
	try {
		const key = 'test-key-123';
		const tag = '<my-card data-secret="1">ok</my-card>';
		const expected = mod.obfuscateHTMLTags(tag, key);
		assert.notEqual(expected, tag);

		for (const comment of ['<!-->', '<!--->', '<!--x--!>']) {
			const input = `${comment}${tag}`;
			const output = mod.obfuscateHTMLTags(input, key);
			assert.equal(output, `${comment}${expected}`, comment);
		}

		// Normal comments keep inner markup untouched, while following tags are obfuscated.
		const normal = `<!-- ${tag} -->${tag}`;
		assert.equal(
			mod.obfuscateHTMLTags(normal, key),
			`<!-- ${tag} -->${expected}`,
		);

		// Unclosed comment still hides everything to EOF.
		const unclosed = `<!-- ${tag}`;
		assert.equal(mod.obfuscateHTMLTags(unclosed, key), unclosed);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
