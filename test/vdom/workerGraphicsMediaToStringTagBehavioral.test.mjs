import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadApis() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/WorkerGraphicsMediaApis.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const {
	VirtualCredentialsContainer,
	VirtualNodeIterator,
	VirtualVisualViewport,
	VirtualXPathResult,
} = await loadApis();

describe('vdom/WorkerGraphicsMediaApis Symbol.toStringTag (E879/E883)', () => {
	test('defines non-enumerable configurable Symbol.toStringTag on Virtual* prototypes', () => {
		const cases = [
			[VirtualCredentialsContainer, 'CredentialsContainer'],
			[VirtualNodeIterator, 'NodeIterator'],
			[VirtualVisualViewport, 'VisualViewport'],
			[VirtualXPathResult, 'XPathResult'],
		];
		for (const [ctor, tag] of cases) {
			const desc = Object.getOwnPropertyDescriptor(
				ctor.prototype,
				Symbol.toStringTag,
			);
			assert.ok(desc, `missing Symbol.toStringTag on ${ctor.name}.prototype`);
			assert.equal(desc.value, tag);
			assert.equal(desc.enumerable, false);
			assert.equal(desc.configurable, true);
			assert.equal(desc.writable, false);
			assert.equal(
				Object.prototype.toString.call(Object.create(ctor.prototype)),
				`[object ${tag}]`,
			);
		}
	});
});
