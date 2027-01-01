import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-fnsrc-fast-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export { holderStatement } from './src/functionSource.ts';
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

test('holderStatement encodes all carried characters with exact round-trip parity', async () => {
	const { mod, dir } = await loadModules();
	try {
		const carried = ['*', '<', '\n', '\r', '\u2028', '\u2029'];
		const sample =
			'function f() { return 2 * 3; }\r\n/* </script> */\u2028var x = 1;\u2029';
		const stmt = mod.holderStatement('$s$j', 'k1', sample, '$s$j');
		assert.ok(stmt);
		const match =
			/^\$s\$j\?\.src\("k1",("(?:\\.|[^"])*"),function\(\)\{\/\*([\s\S]*)\*\/\}\);$/.exec(
				stmt,
			);
		assert.ok(match, 'unexpected holderStatement format');
		const subs = JSON.parse(match[1]);
		let decoded = match[2];
		for (let i = 0; i < carried.length; i++) {
			assert.equal(decoded.includes(carried[i]), false);
			decoded = decoded.replaceAll(subs[i], carried[i]);
		}
		assert.equal(decoded, sample);

		// Clean single-line script without carried chars passes through unchanged.
		const plain = 'function g() { return 1 + 2; }';
		const plainStmt = mod.holderStatement('$s$j', 'k2', plain, '$s$j');
		assert.ok(plainStmt.includes(`function(){/*${plain}*/}`));
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
