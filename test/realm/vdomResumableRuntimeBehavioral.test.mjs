import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);

async function loadResumableRuntime() {
	const res = await esbuild.build({
		entryPoints: ['src/vdom/ResumableRuntime.ts'],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', res.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

test('ResumableRuntime round-trips viewport headers and picks best srcset candidate', async () => {
	const {
		buildViewportRequestHeaders,
		parseViewportRequestHeaders,
		selectSrcsetCandidate,
	} = await loadResumableRuntime();

	const headerPairs = buildViewportRequestHeaders({
		width: 1920,
		height: 1080,
		dpr: 2,
		screenWidth: 2560,
		screenHeight: 1440,
	});
	const map = Object.fromEntries(headerPairs);
	assert.equal(
		map['x-stomp-viewport'] ?? map['X-Stomp-Viewport'],
		'1920x1080;dpr=2;sw=2560;sh=1440',
	);
	const parsed = parseViewportRequestHeaders(headerPairs);
	assert.equal(parsed.width, 1920);
	assert.equal(parsed.height, 1080);
	assert.equal(parsed.dpr, 2);
	assert.equal(parsed.screenWidth, 2560);
	assert.equal(parsed.screenHeight, 1440);

	const picked = selectSrcsetCandidate(
		'small.png 400w, medium.png 800w, large.png 1600w',
		{ width: 600, dpr: 2 },
	);
	assert.equal(picked, 'large.png');
});

test('ResumableRuntime safeJsonClone strips non-JSON safely and handles cycles', async () => {
	const { safeJsonClone } = await loadResumableRuntime();
	const cyclic = { a: 1, b: [2, 3] };
	cyclic.self = cyclic;
	assert.equal(safeJsonClone(cyclic), undefined);
	assert.equal(safeJsonClone(Infinity), null);
	assert.deepEqual(safeJsonClone({ ok: true, n: 42, fn: () => {} }), {
		ok: true,
		n: 42,
	});
});

test('ResumableRuntime fetchSubresourcesFast runs bounded workers and defers errored tasks', async () => {
	const { fetchSubresourcesFast } = await loadResumableRuntime();
	let active = 0;
	let maxActive = 0;
	const tasks = [0, 1, 2, 3, 4].map((i) => ({
		url: `https://example.com/${i}`,
		entryType: 1,
		priority: i,
	}));

	const result = await fetchSubresourcesFast(
		tasks,
		async (task) => {
			active++;
			maxActive = Math.max(maxActive, active);
			await new Promise((r) => setTimeout(r, 8));
			active--;
			if (task.priority === 2) throw new Error('boom-2');
			return `ok-${task.priority}`;
		},
		{ maxWorkers: 2, perAssetTimeoutMs: 200, totalDeadlineMs: 1000 },
	);

	assert.equal(maxActive, 2);
	assert.equal(result.completed.length, 4);
	assert.equal(result.deferredLazy.length, 1);
	assert.equal(result.deferredLazy[0].task.url, 'https://example.com/2');
	assert.equal(result.deferredLazy[0].reason, 'error');
});
