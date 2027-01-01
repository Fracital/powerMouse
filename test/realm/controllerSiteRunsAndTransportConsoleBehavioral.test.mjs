import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					DEBUG_TRANSPORT_KEY,
					debugTransportStored,
					printNote,
				} from './src/controller/transportConsole.ts';
				export { SiteRuns } from './src/controller/siteRuns.ts';
			`,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('transportConsole: debugTransportStored reads localStorage safely and printNote logs by level', async () => {
	const { DEBUG_TRANSPORT_KEY, debugTransportStored, printNote } =
		await loadModules();

	const prevStorage = globalThis.localStorage;
	const prevWarn = console.warn;
	const prevInfo = console.info;
	const warned = [];
	const infoed = [];
	console.warn = (msg) => warned.push(msg);
	console.info = (msg) => infoed.push(msg);

	try {
		globalThis.localStorage = {
			getItem: (k) => (k === DEBUG_TRANSPORT_KEY ? '1' : null),
		};
		assert.equal(debugTransportStored(), true);

		globalThis.localStorage = {
			getItem: () => '0',
		};
		assert.equal(debugTransportStored(), false);

		globalThis.localStorage = {
			getItem: () => {
				throw new Error('blocked');
			},
		};
		assert.equal(debugTransportStored(), false);

		printNote({ level: 'warn', text: 'w1' });
		printNote({ level: 'info', text: 'i1' });
		assert.deepEqual(warned, ['w1']);
		assert.deepEqual(infoed, ['i1']);
	} finally {
		console.warn = prevWarn;
		console.info = prevInfo;
		if (prevStorage === undefined) delete globalThis.localStorage;
		else globalThis.localStorage = prevStorage;
	}
});

test('SiteRuns: tracks origins, stayedAt hash matching, and reload delegation', async () => {
	const { SiteRuns } = await loadModules();
	const asked = [];
	const replaced = [];
	let delivered = 0;

	const runs = new SiteRuns({
		home: 'https://home.example',
		others: () => [],
		changed: () => {},
		window: () => ({
			location: {
				replace: (url) => replaced.push(url),
			},
		}),
		address: async (url, origin) =>
			`${origin}/routed?u=${encodeURIComponent(url)}`,
		nextReport: async () => {},
		ask: async (origin, run, op) => {
			asked.push({ origin, run, kind: op.kind, op });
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
			if (op.kind === 'reload') return { done: true };
			if (op.kind === 'arrive') {
				return { done: true, url: 'https://a.example/page1' };
			}
			return { done: true };
		},
	});

	assert.equal(runs.origin, undefined);
	runs.report(
		'https://a.example',
		{ url: 'https://a.example/page1', canGoBack: true, canGoForward: false },
		null,
		() => {
			delivered++;
		},
		[0, 1],
	);

	// Wait for internal queue to flush
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(runs.origin, 'https://a.example');
	assert.equal(delivered, 1);
	assert.equal(runs.can('back'), false);

	const reloaded = await runs.reload(true);
	assert.equal(reloaded, true);
	assert.ok(asked.some((a) => a.kind === 'reload' && a.op.hard === true));

	// Second run on a different origin enables stepping back
	runs.report(
		'https://b.example',
		{ url: 'https://b.example/page2' },
		null,
		() => {
			delivered++;
		},
		[0, 1],
	);
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(runs.origin, 'https://b.example');
	assert.equal(runs.can('back'), true);
	assert.equal(runs.stayedAt('https://b.example/page2'), false);

	const stepped = await runs.step('back');
	assert.equal(stepped, true);
	assert.equal(replaced.length, 0);
});
