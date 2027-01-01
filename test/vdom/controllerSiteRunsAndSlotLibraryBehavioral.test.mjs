import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

describe('src/controller/slotLibrary', () => {
	test('bundles cleanly via esbuild and exports shareSlotLibrary', async () => {
		const result = await esbuild.build({
			entryPoints: ['src/controller/slotLibrary.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			write: false,
		});
		const code = result.outputFiles[0].text;
		assert.ok(code.includes('function shareSlotLibrary('));
		assert.ok(code.includes('DEFERRED_PATTERNS'));
	});
});

describe('src/controller/siteRuns', () => {
	test('tracks reported origin, canGoBack/canGoForward fallback, stayedAt, and reload', async () => {
		const { SiteRuns } = await loadModule('src/controller/siteRuns.ts');
		const asked = [];
		const runs = new SiteRuns({
			home: 'https://proxy.example',
			others: () => [],
			changed: () => {},
			window: () => ({
				location: {
					replace: () => {},
				},
			}),
			address: async (url, origin) => `${origin}/stomp/k/html/${url}`,
			nextReport: async () => {},
			ask: async (origin, run, op) => {
				asked.push({ origin, run, op });
				if (op.kind === 'sync') {
					return {
						done: true,
						state: {
							index: 0,
							skips: [false],
							exact: true,
							touched: 1,
							undecided: false,
						},
					};
				}
				return { done: true };
			},
		});

		assert.equal(runs.origin, undefined);
		assert.equal(runs.can('back'), false);
		assert.equal(runs.can('forward'), false);
		assert.equal(await runs.reload(true), null);
		assert.equal(runs.stayedAt('https://slot1.example/page'), false);

		let delivered = false;
		runs.report(
			'https://slot1.example',
			{
				url: 'https://site.example/a',
				title: 'A',
				canGoBack: true,
				canGoForward: false,
				icon: null,
			},
			'push',
			() => {
				delivered = true;
			},
			[0, 1],
		);
		await new Promise((resolve) => setTimeout(resolve, 25));
		assert.equal(delivered, true);
		assert.equal(runs.origin, 'https://slot1.example');
		assert.equal(await runs.reload(true), true);
		assert.ok(
			asked.some(
				(entry) => entry.op.kind === 'reload' && entry.op.hard === true,
			),
		);
	});
});
