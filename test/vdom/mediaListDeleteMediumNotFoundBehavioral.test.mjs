import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadCssom() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualMediaList } from './src/vdom/mdnCssomObservers.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { VirtualMediaList } = await loadCssom();

describe('VirtualMediaList.deleteMedium', () => {
	test('removes existing medium and throws NotFoundError DOMException when absent', () => {
		const list = new VirtualMediaList('screen, projection');
		assert.equal(list.length, 2);

		list.deleteMedium('screen');
		assert.equal(list.length, 1);
		assert.equal(list.item(0), 'projection');

		assert.throws(
			() => list.deleteMedium('print'),
			(err) => err instanceof DOMException && err.name === 'NotFoundError',
		);
		assert.throws(
			() => list.deleteMedium('screen'),
			(err) => err instanceof DOMException && err.name === 'NotFoundError',
		);
	});
});
