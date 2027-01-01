import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-win-enc-ins-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export { addWindowRoutes, windowURL } from './src/server/windowURLs.ts';
					export {
						documentEncodingOf,
						rememberDocumentEncoding,
					} from './src/server/documentEncodings.ts';
					export {
						postNotices,
						rememberUpgradeInsecure,
						upgradesInsecure,
					} from './src/server/insecureRequests.ts';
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

test('windowURLs resolves registered routes, skips about/blob, and caches results', async () => {
	const { mod, dir } = await loadModules();
	try {
		assert.equal(mod.windowURL('https://host.example/stomp/id/html/a'), null);
		let calls = 0;
		mod.addWindowRoutes('/stomp/id/', (url) => {
			calls++;
			if (!url.includes('/stomp/id/')) return undefined;
			if (url.endsWith('/bad')) return 'not a url';
			if (url.endsWith('/null')) return null;
			return 'https://app.example/page';
		});
		assert.equal(mod.windowURL('about:blank'), null);
		assert.equal(mod.windowURL('blob:https://host.example/1'), null);
		assert.equal(calls, 0);

		const u1 = mod.windowURL('https://host.example/stomp/id/html/a');
		const u2 = mod.windowURL('https://host.example/stomp/id/html/a');
		assert.equal(u1.href, 'https://app.example/page');
		assert.equal(u2, u1);
		assert.equal(calls, 1);

		assert.equal(mod.windowURL('https://host.example/stomp/id/html/bad'), null);
		assert.equal(
			mod.windowURL('https://host.example/stomp/id/html/null'),
			null,
		);
		assert.equal(mod.windowURL('https://other.example/page'), null);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('documentEncodings keeps legacy encodings only and clears on utf-8/utf-16', async () => {
	const { mod, dir } = await loadModules();
	try {
		assert.equal(mod.documentEncodingOf(undefined), 'utf-8');
		mod.rememberDocumentEncoding('c1', 'shift_jis');
		assert.equal(mod.documentEncodingOf('c1'), 'shift_jis');
		mod.rememberDocumentEncoding('c1', 'utf-8');
		assert.equal(mod.documentEncodingOf('c1'), 'utf-8');
		mod.rememberDocumentEncoding('c1', 'windows-1252');
		assert.equal(mod.documentEncodingOf('c1'), 'windows-1252');
		mod.rememberDocumentEncoding('c1', 'utf-16le');
		assert.equal(mod.documentEncodingOf('c1'), 'utf-8');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('insecureRequests tracks upgrade-insecure-requests with hash stripping and backfill', async () => {
	const { mod, dir } = await loadModules();
	try {
		const route = 'https://host.example/stomp/id/html/doc';
		assert.equal(mod.upgradesInsecure('c1', route), false);

		mod.rememberUpgradeInsecure(`${route}#h1`, 'c1', true);
		assert.equal(mod.upgradesInsecure('c1'), true);
		assert.equal(mod.upgradesInsecure('c2', `${route}#h2`), true);
		// c2 was backfilled from the URL hit.
		assert.equal(mod.upgradesInsecure('c2'), true);

		mod.rememberUpgradeInsecure(route, 'c1', false);
		assert.equal(mod.upgradesInsecure('c1'), false);
		assert.equal(mod.upgradesInsecure(undefined, route), false);

		// Safe no-op when clients global is absent.
		await mod.postNotices([{ kind: 'upgraded' }], 'c1', route);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
