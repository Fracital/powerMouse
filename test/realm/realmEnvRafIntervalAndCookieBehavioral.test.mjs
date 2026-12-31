import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w446-beh-'));
	const out = path.join(dir, 'env.mjs');
	await build({
		entryPoints: ['src/realm/environment.ts'],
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

test('RealmEnvironment cookie getter/setter and rAF/interval/microtask teardown', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const env = new mod.RealmEnvironment({ url: 'https://app.example/' });
		env.setDocumentCookie('theme=solar; Path=/');
		env.cookieJar.setCookie(
			'secret=1; HttpOnly; Path=/',
			new URL('https://app.example/'),
			true,
		);
		env.setDocumentCookie('secret=tampered; Path=/');
		assert.equal(env.getDocumentCookie().includes('theme=solar'), true);
		assert.equal(env.getDocumentCookie().includes('secret='), false);
		assert.equal(
			env.cookieJar
				.getCookieHeader(new URL('https://app.example/'), true)
				.includes('secret=1'),
			true,
		);

		const rafId = env.requestAnimationFrame(() => {});
		env.cancelAnimationFrame(rafId);

		let ticks = 0;
		const ivId = env.setInterval(() => {
			ticks++;
		}, 10);
		env.clearInterval(ivId);

		let ranAfterDispose = false;
		env.setInterval(() => {
			ranAfterDispose = true;
		}, 10);
		env.requestAnimationFrame(() => {
			ranAfterDispose = true;
		});
		env.queueMicrotask(() => {
			ranAfterDispose = true;
		});
		env.dispose();

		await new Promise((r) => setTimeout(r, 35));
		assert.equal(ticks, 0);
		assert.equal(ranAfterDispose, false);
		assert.equal(env.disposed, true);
	} finally {
		await cleanup();
	}
});
