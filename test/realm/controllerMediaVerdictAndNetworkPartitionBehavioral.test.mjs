import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { mediaVerdict } from './src/controller/mediaVerdict.ts';
				export {
					NETWORK_PARTITION,
					networkPartitionName,
				} from './src/transport/networkPartition.ts';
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

test('networkPartition: formats same-site, cross-site, and opaque names', async () => {
	const { NETWORK_PARTITION, networkPartitionName } = await loadModules();
	assert.equal(NETWORK_PARTITION, '$stomp$network');
	assert.equal(networkPartitionName(null, null, false), 'opaque');
	assert.equal(
		networkPartitionName('https://a.example', 'https://a.example', false),
		'https://a.example same-site',
	);
	assert.equal(
		networkPartitionName('https://a.example', 'https://b.example', false),
		'https://a.example cross-site',
	);
	assert.equal(
		networkPartitionName('https://a.example', 'https://a.example', true),
		'https://a.example cross-site',
	);
	assert.equal(
		networkPartitionName(null, 'https://b.example', false),
		'https://b.example same-site',
	);
});

test('mediaVerdict: returns null without featurePolicy and returns structured DOMException', async () => {
	const { mediaVerdict } = await loadModules();
	const prevDoc = globalThis.document;
	let removed = 0;
	let nextDoc = { featurePolicy: null };
	const nextGtm = async () => {
		throw { name: 'OverconstrainedError', message: 'bad', constraint: 'width' };
	};
	globalThis.document = {
		createElement: () => ({
			setAttribute: () => {},
			remove: () => {
				removed++;
			},
			contentDocument: nextDoc,
			contentWindow: { navigator: { mediaDevices: { getUserMedia: nextGtm } } },
		}),
		documentElement: {
			appendChild: () => {},
		},
	};
	try {
		assert.equal(await mediaVerdict({ video: true }), null);
		assert.equal(removed, 1);

		nextDoc = { featurePolicy: {} };
		const verdict = await mediaVerdict({ video: { width: { exact: 99999 } } });
		assert.deepEqual(verdict, {
			name: 'OverconstrainedError',
			message: 'bad',
			constraint: 'width',
		});
		assert.equal(removed, 2);
	} finally {
		if (prevDoc === undefined) delete globalThis.document;
		else globalThis.document = prevDoc;
	}
});
