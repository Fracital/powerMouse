import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadOpenerFacts() {
	const result = await esbuild.build({
		entryPoints: ['src/inject/dom/openerFacts.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-context',
				setup(build) {
					build.onResolve({ filter: /^\.\/modules\/Context$/ }, () => ({
						path: 'context',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /^context$/, namespace: 'stub' }, () => ({
						contents: 'export const initialBlank = () => false;',
						loader: 'js',
					}));
				},
			},
		],
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { openerFacts } = await loadOpenerFacts();

function makeClient(frames, baseTarget = null) {
	const seen = [];
	const win = {
		document: {
			querySelector: () =>
				baseTarget ? { getAttribute: () => baseTarget } : null,
		},
		location: { href: 'https://a.test/' },
	};
	win.top = win;
	const client = {
		isDOM: true,
		names: { client: '__c' },
		global: win,
		proxiedTop: win,
		originKey: 'https://a.test',
		scriptFacts: { coop: ['same-origin', ''] },
		hasFrameNamed: (name) => {
			seen.push(name);
			return frames.has(name);
		},
	};
	win.__c = client;
	return { client, seen };
}

describe('src/inject/dom/openerFacts case-sensitive frame names', () => {
	test('passes original-case target and base[target] to hasFrameNamed', () => {
		const mixed = makeClient(new Set(['MyFrame']));
		assert.deepEqual(
			openerFacts(mixed.client, ['MyFrame', false], () => null),
			[false, 'same-origin', 'https://a.test', ''],
		);
		assert.deepEqual(mixed.seen, ['MyFrame']);

		const mismatch = makeClient(new Set(['MyFrame']));
		assert.deepEqual(
			openerFacts(mismatch.client, ['myframe', false], () => null),
			[true, 'same-origin', 'https://a.test', ''],
		);
		assert.deepEqual(mismatch.seen, ['myframe']);

		const fromBase = makeClient(new Set(['PanelA']), 'PanelA');
		assert.deepEqual(
			openerFacts(fromBase.client, [null, false], () => null),
			[false, 'same-origin', 'https://a.test', ''],
		);
		assert.deepEqual(fromBase.seen, ['PanelA']);

		const reserved = makeClient(new Set());
		assert.deepEqual(
			openerFacts(reserved.client, ['_SELF', false], () => null),
			[false, 'same-origin', 'https://a.test', ''],
		);
		assert.deepEqual(reserved.seen, []);
	});
});
