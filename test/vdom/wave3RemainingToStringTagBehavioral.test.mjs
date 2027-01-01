import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

const EXPECTED_CLASSES = [
	'FileList',
	'DataTransferItem',
	'DataTransferItemList',
	'ClipboardEvent',
	'DragEvent',
	'AnimationEvent',
	'TransitionEvent',
	'BeforeUnloadEvent',
	'PageTransitionEvent',
	'SecurityPolicyViolationEvent',
	'ReportBody',
	'Report',
	'ReportingHub',
	'ReportingObserver',
	'GeolocationCoordinates',
	'GeolocationPosition',
	'GeolocationPositionError',
	'Geolocation',
	'Notification',
	'WakeLockSentinel',
	'WakeLock',
];

async function loadWave3() {
	const exportsList = EXPECTED_CLASSES.map((n) => `Virtual${n}`).join(', ');
	const result = await esbuild.build({
		stdin: {
			contents: `export { ${exportsList} } from './src/realm/mdnWave3Platform.ts';`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64') +
		`#${++harnessId}`;
	return await import(url);
}

test('all 21 remaining mdnWave3Platform Virtual* prototypes expose matching Symbol.toStringTag', async () => {
	const mod = await loadWave3();
	for (const name of EXPECTED_CLASSES) {
		const ctor = mod[`Virtual${name}`];
		assert.equal(typeof ctor, 'function', `missing Virtual${name}`);
		const desc = Object.getOwnPropertyDescriptor(
			ctor.prototype,
			Symbol.toStringTag,
		);
		assert.ok(
			desc && typeof desc.get === 'function',
			`missing getter on Virtual${name}`,
		);
		assert.equal(
			Object.prototype.toString.call(Object.create(ctor.prototype)),
			`[object ${name}]`,
		);
	}
});
