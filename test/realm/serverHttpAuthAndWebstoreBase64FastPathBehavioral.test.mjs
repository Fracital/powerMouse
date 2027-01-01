import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-ha-b64-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export { encodeBase64 } from './src/base64.ts';
					export {
						authenticate,
						forgetAuthorizations,
					} from './src/server/httpAuth.ts';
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

test('httpAuth Basic header uses shared encodeBase64 with exact UTF-8 parity', async () => {
	const { mod, dir } = await loadModules();
	try {
		mod.forgetAuthorizations();
		const url = new URL('https://auth-b64.example/p');
		for (const [user, password] of [
			['alice', 'pw'],
			['user-ü', 'päss-🔑'],
			['u'.repeat(128), 'p'.repeat(256)],
		]) {
			const sent = [];
			const res = await mod.authenticate(
				new Response('no', {
					status: 401,
					headers: { 'www-authenticate': `Basic realm="${user.slice(0, 6)}"` },
				}),
				url,
				'GET',
				null,
				{ user, password },
				async (header) => {
					sent.push(header);
					return new Response('ok', { status: 200 });
				},
			);
			assert.equal(res.status, 200);
			assert.equal(
				sent[0],
				`Basic ${Buffer.from(`${user}:${password}`, 'utf8').toString('base64')}`,
			);
		}
		mod.forgetAuthorizations();
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
