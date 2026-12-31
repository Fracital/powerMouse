import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadRewrites() {
	const outDir = join(
		tmpdir(),
		`stomp-site-arr-dep-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'rewrites.mjs');
	await esbuild.build({
		entryPoints: ['src/server/rewrites.ts'],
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

test('server rewrites: siteArrived and siteDeparture round-trip referrer, policy, hop, and initiator', async () => {
	const { mod, cleanup } = await loadRewrites();
	try {
		const destUrl = 'https://slot-b.test/stomp/d1/html/enc-dest';
		const real = 'https://dest.example/page';
		const req = new Request(destUrl);

		mod.siteArrived(req, real, {
			path: '/stomp/d1/html/enc-dest',
			referrer: '/stomp/d1/html/enc-ref',
			policy: 'strict-origin',
			hop: {
				first: 'https://slot-a.test/stomp/d1/html/enc-start?q=1#h',
				count: 1,
				sameOrigin: false,
			},
			initiator: {
				referrer: '/stomp/d1/html/enc-init',
				policy: 'origin',
				origin: 'https://init.example',
				activated: true,
			},
		});

		const dep = await mod.siteDeparture(req, real, 0);
		assert.equal(dep.referrer, '/stomp/d1/html/enc-ref');
		assert.equal(dep.policy, 'strict-origin');
		assert.equal(
			dep.hop?.first,
			'https://slot-b.test/stomp/d1/html/enc-start?q=1#h',
		);
		assert.equal(dep.hop?.count, 1);
		assert.equal(dep.initiator?.referrer, '/stomp/d1/html/enc-init');
		assert.equal(dep.initiator?.policy, 'origin');
		assert.equal(dep.initiator?.origin, 'https://init.example');
		assert.equal(dep.initiator?.activated, true);
		assert.equal(typeof dep.initiator?.at, 'number');

		// Second departure consumes return/hop/initiator state
		const second = await mod.siteDeparture(req, real, 0);
		assert.equal(second.referrer, undefined);
		assert.equal(second.hop, undefined);
		assert.equal(second.initiator, undefined);

		// Invalid hop.first URL is dropped cleanly without throwing
		const req2 = new Request('https://slot-c.test/stomp/d1/html/enc-2');
		mod.siteArrived(req2, 'https://dest2.example/', {
			path: '/stomp/d1/html/enc-2',
			hop: { first: 'not a valid url', count: 2 },
			initiator: {
				referrer: 'https://evil.example/not-rooted',
				policy: 'no-referrer',
				origin: 'https://evil.example',
				activated: false,
			},
		});
		const dep2 = await mod.siteDeparture(req2, 'https://dest2.example/', 0);
		assert.equal('first' in (dep2.hop ?? {}), false);
		assert.equal(dep2.initiator?.referrer, '');
		assert.equal(dep2.initiator?.activated, false);

		// Lifecycle notification helpers tolerate missing entries
		assert.doesNotThrow(() => mod.hardLoadEnded('no-such-client'));
		assert.doesNotThrow(() => mod.bundleRequested('no-such-client'));
		assert.doesNotThrow(() => mod.setNavigationStayed(() => {}));
	} finally {
		cleanup();
	}
});
