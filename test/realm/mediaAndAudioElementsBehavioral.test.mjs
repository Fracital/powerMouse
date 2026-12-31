import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			export {
				VirtualHTMLAudioElement,
				VirtualHTMLMediaElement,
				createHtmlElementForTag,
			} from './src/vdom/mdnHtmlElements.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const {
	VirtualDocument,
	VirtualHTMLAudioElement,
	VirtualHTMLMediaElement,
	createHtmlElementForTag,
} = mod;

describe('src/vdom/mdnHtmlElements.ts VirtualHTMLMediaElement and audio behavioral', () => {
	test('exposes constants and enforces currentTime and volume validation guards', () => {
		const doc = new VirtualDocument();
		const audio = createHtmlElementForTag(doc, 'audio');
		assert.equal(audio instanceof VirtualHTMLAudioElement, true);
		assert.equal(audio instanceof VirtualHTMLMediaElement, true);
		assert.equal(VirtualHTMLMediaElement.NETWORK_EMPTY, 0);
		assert.equal(VirtualHTMLMediaElement.HAVE_ENOUGH_DATA, 4);
		assert.equal(audio.paused, true);
		assert.equal(audio.ended, false);
		assert.equal(Number.isNaN(audio.duration), true);

		audio.src = 'https://example.test/sound.mp3';
		assert.equal(audio.currentSrc, 'https://example.test/sound.mp3');

		audio.currentTime = -5;
		assert.equal(audio.currentTime, 0);
		audio.currentTime = 12.5;
		assert.equal(audio.currentTime, 12.5);
		assert.throws(() => {
			audio.currentTime = NaN;
		}, TypeError);

		assert.throws(() => {
			audio.volume = Infinity;
		}, TypeError);
		assert.throws(
			() => {
				audio.volume = 1.5;
			},
			(err) => err.name === 'IndexSizeError',
		);
		assert.throws(
			() => {
				audio.volume = -0.1;
			},
			(err) => err.name === 'IndexSizeError',
		);
	});

	test('fires volumechange only when muted or volume changes', () => {
		const doc = new VirtualDocument();
		const audio = createHtmlElementForTag(doc, 'audio');
		let events = 0;
		audio.addEventListener('volumechange', () => {
			events += 1;
		});

		audio.defaultMuted = true;
		assert.equal(audio.muted, true);
		assert.equal(events, 0);

		audio.muted = true;
		assert.equal(events, 0);

		audio.muted = false;
		assert.equal(audio.muted, false);
		assert.equal(events, 1);

		audio.volume = 1;
		assert.equal(events, 1);

		audio.volume = 0.5;
		assert.equal(audio.volume, 0.5);
		assert.equal(events, 2);
	});
});
