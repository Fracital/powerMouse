import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModule() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-sri-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export {
						INTEGRITY_MARK,
						NO_INTEGRITY,
						base64Standard,
						integrityMark,
						markIntegrity,
						splitIntegrityMark,
						strongestItems,
					} from './src/sri.ts';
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

test('sri integrityMark and strongestItems parse valid tokens and reject malformed ones', async () => {
	const { mod, dir } = await loadModule();
	try {
		assert.equal(mod.integrityMark(null), '');
		assert.equal(mod.integrityMark(undefined), '');
		assert.equal(
			mod.integrityMark(''),
			`${mod.INTEGRITY_MARK}${mod.NO_INTEGRITY}`,
		);
		assert.equal(
			mod.integrityMark('   \t\r\n  '),
			`${mod.INTEGRITY_MARK}${mod.NO_INTEGRITY}`,
		);
		assert.equal(
			mod.integrityMark(
				'sha-1-abc sha256- sha256-abc=== sha256-abc!def SHA256-abc=',
			),
			`${mod.INTEGRITY_MARK}${mod.NO_INTEGRITY}`,
		);

		assert.equal(
			mod.integrityMark(
				'sha256-a+b/c= sha-384-d_e-f==?ct=text/js sha512-ghij==',
			),
			';sri=256-a-b_c.384-d_e-f.512-ghij',
		);

		assert.deepEqual(
			mod.strongestItems(
				'sha256-a+b/c= sha-384-d_e-f==?ct=text/js sha-384-xyz',
			),
			[
				{ algorithm: 'sha384', digest: 'd/e+f===' },
				{ algorithm: 'sha384', digest: 'xyz=' },
			],
		);
		assert.equal(mod.base64Standard('a-b_c'), 'a+b/c===');

		assert.equal(
			mod.markIntegrity(
				'https://host.example/stomp/id/script/abc',
				'sha384-abcd',
				'/stomp/id/',
			),
			'https://host.example/stomp/id/script;sri=384-abcd/abc',
		);
		assert.deepEqual(mod.splitIntegrityMark('script;sri=384-abcd'), [
			'script',
			'384-abcd',
		]);
		assert.deepEqual(mod.splitIntegrityMark('script'), ['script', '']);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
