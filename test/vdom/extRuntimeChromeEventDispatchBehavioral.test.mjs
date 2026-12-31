import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { ChromeEvent } from './src/extensions/runtime/context.ts';
				export { useNatives } from './src/extensions/runtime/natives.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const mod = await loadBundle();
mod.useNatives({ TypeError, setTimeout });

test('ChromeEvent dispatch handles empty, single-listener accept/error, and multi-listener snapshot', () => {
	const errors = [];
	const ctx = { listenerError: (e) => errors.push(e) };
	const ev = new mod.ChromeEvent(ctx, 'tabs.onUpdated');

	assert.deepEqual(ev.dispatch(['a']), []);

	const single = () => {
		throw new Error('single-boom');
	};
	ev.api.addListener(single, { tag: 'skip' });
	assert.deepEqual(
		ev.dispatch(['x'], (opts) => opts?.[0]?.tag === 'keep'),
		[],
	);
	assert.equal(errors.length, 0);

	assert.deepEqual(ev.dispatch(['x']), []);
	assert.equal(errors.length, 1);
	assert.equal(errors[0].message, 'single-boom');

	ev.api.removeListener(single);
	const seen = [];
	const first = (v) => {
		seen.push(`first:${v}`);
		ev.api.removeListener(first);
		return 1;
	};
	const throws = () => {
		seen.push('throws');
		throw new Error('multi-boom');
	};
	const last = (v) => {
		seen.push(`last:${v}`);
		return 3;
	};
	ev.api.addListener(first);
	ev.api.addListener(throws);
	ev.api.addListener(last);

	const results = ev.dispatch(['ok']);
	assert.deepEqual(seen, ['first:ok', 'throws', 'last:ok']);
	assert.deepEqual(results, [1, 3]);
	assert.equal(errors.length, 2);
	assert.equal(errors[1].message, 'multi-boom');
});
