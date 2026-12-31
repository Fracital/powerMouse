import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadDnrModule() {
	const outDir = join(
		tmpdir(),
		`stomp-dnr-perm-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'dnr.mjs');
	await esbuild.build({
		entryPoints: ['src/server/dnr.ts'],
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

test('DnrHost: hostPermissions, withheldHostPermissions, frame linking, and worker owner attribution', async () => {
	const { mod, cleanup } = await loadDnrModule();
	try {
		const host = new mod.DnrHost();
		const withheldHits = [];
		const sameFrameCalls = [];
		host.hooks.withheld = (id, req) => withheldHits.push({ id, url: req.url });
		host.tabOf = (client) => (client === 'top-1' ? 5 : -1);
		host.hostNavigationTab = (url) => (url === 'https://top.example/' ? 5 : -1);
		host.frameIdOf = (client) =>
			client === 'child-1' ? 11 : client === 'child-2' ? 12 : -1;
		host.sameFrame = (next, prev) => sameFrameCalls.push([next, prev]);
		host.ownerOf = (client) => (client === 'worker-1' ? 'child-1' : undefined);

		const warnings = host.install({
			id: 'ext-perm',
			hostPermissions: ['https://allowed.example/*'],
			withheldHostPermissions: ['https://withheld.example/*'],
			rulesets: [
				{
					id: 'r1',
					enabled: true,
					rules: [
						{
							id: 1,
							priority: 1,
							action: {
								type: 'redirect',
								redirect: { url: 'https://alt.example/x' },
							},
							condition: {
								urlFilter: '|https://',
								resourceTypes: ['xmlhttprequest'],
							},
						},
						{
							id: 2,
							priority: 1,
							action: { type: 'block' },
							condition: {
								urlFilter: '||worker-block.example/',
								resourceTypes: ['xmlhttprequest'],
							},
						},
					],
				},
			],
		});
		assert.deepEqual(warnings, []);

		// redirect allowed when both URL and initiator match hostPermissions
		const okRedir = host.beforeRequest({
			url: 'https://allowed.example/api',
			method: 'GET',
			destination: '',
			navigation: false,
			topLevel: false,
			source: 'https://allowed.example/page',
		});
		assert.equal(okRedir?.outcome.type, 'redirect');

		// redirect denied when initiator lacks hostPermissions
		const deniedInit = host.beforeRequest({
			url: 'https://allowed.example/api',
			method: 'GET',
			destination: '',
			navigation: false,
			topLevel: false,
			source: 'https://other.example/page',
		});
		assert.notEqual(deniedInit?.outcome.type, 'redirect');

		// withheld host permission reports to hooks.withheld
		host.beforeRequest({
			url: 'https://withheld.example/api',
			method: 'GET',
			destination: '',
			navigation: false,
			topLevel: false,
			source: 'https://withheld.example/page',
		});
		assert.equal(withheldHits.length, 1);
		assert.equal(withheldHits[0].url, 'https://withheld.example/api');

		// commit top frame, nested child frame via frameSrc, then self-navigation calling sameFrame + linked()
		const topNav = host.beforeRequest({
			url: 'https://top.example/',
			method: 'GET',
			destination: 'document',
			navigation: true,
			topLevel: true,
			source: '',
			resultingClientId: 'top-1',
		});
		assert.equal(topNav.flow.tabId, 5);
		host.committed(topNav.flow, null);

		const childNav = host.beforeRequest({
			url: 'https://child.example/frame1',
			method: 'GET',
			destination: 'iframe',
			navigation: true,
			topLevel: false,
			source: 'https://top.example/',
			resultingClientId: 'child-1',
			startedBy: { client: 'top-1', frameSrc: true },
		});
		assert.equal(childNav.flow.parent, 'top-1');
		assert.equal(childNav.flow.tabId, 5);
		host.committed(childNav.flow, null);

		const childSelfNav = host.beforeRequest({
			url: 'https://child.example/frame2',
			method: 'GET',
			destination: 'iframe',
			navigation: true,
			topLevel: false,
			source: 'https://child.example/frame1',
			resultingClientId: 'child-2',
			startedBy: { client: 'child-1', frameSrc: false },
		});
		assert.equal(childSelfNav.flow.parent, 'top-1');
		assert.deepEqual(sameFrameCalls, [['child-2', 'child-1']]);
		host.committed(childSelfNav.flow, null);
		host.linked('child-2', 'child-1');

		// dedicated worker request resolves to owner child-1 in tab 5
		const workerReq = host.beforeRequest({
			url: 'https://worker-block.example/data',
			method: 'GET',
			destination: '',
			navigation: false,
			topLevel: false,
			source: 'https://child.example/frame1',
			clientId: 'worker-1',
		});
		assert.equal(workerReq.flow.frame, 'child-1');
		assert.equal(workerReq.flow.tabId, 5);
		assert.equal(workerReq.outcome.type, 'block');
	} finally {
		cleanup();
	}
});
