import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadClientHints() {
	const outDir = join(
		tmpdir(),
		`stomp-ch-delegate-meta-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'clientHints.mjs');
	await esbuild.build({
		entryPoints: ['src/server/clientHints.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('server clientHints: parseDelegateCH, metaHints, and policyAllows', async () => {
	const { mod, cleanup } = await loadClientHints();
	try {
		// parseDelegateCH lowercases, strips path, drops invalid/non-http origins and non-hint names
		const delegated = mod.parseDelegateCH(
			'Sec-CH-Viewport-Width https://a.example/path ftp://bad.example not-a-url; not-a-hint https://x.example',
		);
		assert.deepEqual(delegated.get('sec-ch-viewport-width'), [
			'https://a.example',
		]);
		assert.equal(delegated.has('not-a-hint'), false);

		// metaHints fast path without accept-ch / delegate-ch
		const empty = mod.metaHints('<html><head><title>Hi</title></head></html>');
		assert.deepEqual(empty.accept, []);
		assert.equal(empty.delegate.size, 0);

		// metaHints dedupes accept-ch and merges multiple delegate-ch metas
		const parsed = mod.metaHints(`
			<meta http-equiv="Accept-CH" content="Viewport-Width, Sec-CH-UA-Platform">
			<meta http-equiv='accept-ch' content='Viewport-Width'>
			<meta http-equiv="Delegate-CH" content="Sec-CH-UA-Platform https://a.example">
			<meta http-equiv="Delegate-CH" content="Sec-CH-UA-Platform https://b.example">
			<meta http-equiv="Accept-CH">
		`);
		assert.deepEqual(parsed.accept, ['viewport-width', 'sec-ch-ua-platform']);
		assert.deepEqual(parsed.delegate.get('sec-ch-ua-platform'), [
			'https://a.example',
			'https://b.example',
		]);

		// policyAllows checks disabled set, declared allowlist, and self default
		const policy = {
			self: 'https://self.example',
			disabled: new Set(['ch-dpr']),
			declared: new Map([
				[
					'ch-viewport-width',
					{ all: false, self: true, origins: ['https://cdn.example'] },
				],
			]),
		};
		assert.equal(
			mod.policyAllows(policy, 'ch-dpr', 'https://self.example'),
			false,
		);
		assert.equal(
			mod.policyAllows(policy, 'ch-viewport-width', 'https://cdn.example'),
			true,
		);
		assert.equal(
			mod.policyAllows(policy, 'ch-viewport-width', 'https://other.example'),
			false,
		);
		assert.equal(
			mod.policyAllows(policy, 'ch-device-memory', 'https://self.example'),
			true,
		);
		assert.equal(
			mod.policyAllows(policy, 'ch-device-memory', 'https://other.example'),
			false,
		);
	} finally {
		cleanup();
	}
});
