import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w612-beh-'));
	const out = path.join(dir, 'ch.mjs');
	await build({
		entryPoints: ['src/server/clientHints.ts'],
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

test('metaHints scans only the head section before </head> or <body>', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const withHead =
			'<html><head><meta http-equiv="Accept-CH" content="Sec-CH-UA-Model"></head><body><meta http-equiv="Accept-CH" content="Sec-CH-UA-Arch"></body></html>';
		assert.deepEqual(mod.metaHints(withHead).accept, ['sec-ch-ua-model']);

		const omittedHeadClose =
			'<html><head><meta http-equiv="Accept-CH" content="Sec-CH-UA-Platform"><body><meta http-equiv="Accept-CH" content="Sec-CH-UA-Bitness"></body></html>';
		assert.deepEqual(mod.metaHints(omittedHeadClose).accept, [
			'sec-ch-ua-platform',
		]);

		const fragment =
			'<meta http-equiv="Accept-CH" content="Sec-CH-UA-Full-Version">';
		assert.deepEqual(mod.metaHints(fragment).accept, [
			'sec-ch-ua-full-version',
		]);

		const bodyOnly =
			'<html><head><title>t</title></head><body><p>accept-ch delegate-ch</p></body></html>';
		assert.deepEqual(mod.metaHints(bodyOnly).accept, []);
	} finally {
		await cleanup();
	}
});
