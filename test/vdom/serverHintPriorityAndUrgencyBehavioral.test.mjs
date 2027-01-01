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

const { parseAcceptCH } = await loadModule('src/server/hintNames.ts');
const { chromePriority, queueUrgency } = await loadModule(
	'src/server/headerOrder.ts',
);

describe('src/server/hintNames parseAcceptCH', () => {
	test('dedupes known hints, strips params, skips unknown tokens, and rejects quoted strings', () => {
		assert.deepEqual(
			parseAcceptCH(
				'Sec-CH-UA-Platform;v=1, unknown-hint, sec-ch-ua-platform, DPR',
			),
			['sec-ch-ua-platform', 'dpr'],
		);
		assert.deepEqual(parseAcceptCH('   '), []);
		assert.equal(parseAcceptCH('"sec-ch-ua"'), null);
	});
});

describe('src/server/headerOrder chromePriority and queueUrgency', () => {
	test('matches documented RFC 9218 Chrome priorities and queue urgencies', () => {
		const nav = {
			navigation: true,
			destination: 'document',
			mode: 'navigate',
			method: 'GET',
		};
		assert.equal(chromePriority(nav), 'u=0, i');
		assert.equal(queueUrgency(nav), 0);

		const style = {
			navigation: false,
			destination: 'style',
			mode: 'no-cors',
			method: 'GET',
		};
		assert.equal(chromePriority(style), 'u=0');
		assert.equal(queueUrgency(style), 0);

		const script = { ...style, destination: 'script' };
		assert.equal(chromePriority(script), null);
		assert.equal(queueUrgency(script), 2);

		const image = { ...style, destination: 'image' };
		assert.equal(chromePriority(image), 'i');
		assert.equal(queueUrgency(image), 3);

		const worker = { ...style, destination: 'worker' };
		assert.equal(chromePriority(worker), 'u=4, i');
		assert.equal(queueUrgency(worker), 4);

		const fetch = { ...style, destination: 'empty' };
		assert.equal(chromePriority(fetch), 'u=1, i');
		assert.equal(queueUrgency(fetch), 1);
	});
});
