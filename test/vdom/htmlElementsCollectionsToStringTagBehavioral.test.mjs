import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const entry = path.resolve('src/vdom/mdnHtmlElements.ts');
	const res = await esbuild.build({
		stdin: {
			contents: `export { VirtualHTMLFormControlsCollection, VirtualRadioNodeList } from ${JSON.stringify(entry)};`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = res.outputFiles[0].text;
	const b64 = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/vdom/VirtualDOM.ts form collection Symbol.toStringTag', () => {
	it('returns HTMLFormControlsCollection and RadioNodeList tags', async () => {
		const { VirtualHTMLFormControlsCollection, VirtualRadioNodeList } =
			await loadModule();

		assert.equal(
			Object.prototype.toString.call(new VirtualHTMLFormControlsCollection([])),
			'[object HTMLFormControlsCollection]',
		);
		assert.equal(
			Object.prototype.toString.call(new VirtualRadioNodeList([])),
			'[object RadioNodeList]',
		);
	});
});
