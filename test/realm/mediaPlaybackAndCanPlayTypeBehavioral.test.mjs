import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			export {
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

const { VirtualDocument, VirtualHTMLMediaElement, createHtmlElementForTag } =
	mod;

describe('src/vdom/mdnHtmlElements.ts VirtualHTMLMediaElement playback and canPlayType behavioral', () => {
	test('handles play, pause, load, playbackRate guards, preload, and crossOrigin', async () => {
		const doc = new VirtualDocument();
		const media = createHtmlElementForTag(doc, 'video');
		const events = [];
		for (const type of ['play', 'pause', 'emptied']) {
			media.addEventListener(type, () => events.push(type));
		}

		assert.throws(() => {
			media.playbackRate = Number.NaN;
		}, TypeError);
		assert.throws(() => {
			media.defaultPlaybackRate = Infinity;
		}, TypeError);
		media.playbackRate = 1.5;
		media.defaultPlaybackRate = 2;
		assert.equal(media.playbackRate, 1.5);
		assert.equal(media.defaultPlaybackRate, 2);

		media.preload = 'METADATA';
		assert.equal(media.preload, 'metadata');
		media.preload = 'invalid';
		assert.equal(media.preload, '');

		media.crossOrigin = 'use-credentials';
		assert.equal(media.crossOrigin, 'use-credentials');
		media.crossOrigin = null;
		assert.equal(media.crossOrigin, null);

		await media.play();
		await media.play();
		assert.equal(media.paused, false);
		assert.deepEqual(events, ['play']);

		media.pause();
		media.pause();
		assert.equal(media.paused, true);
		assert.deepEqual(events, ['play', 'pause']);

		media.src = 'https://example.test/clip.mp4';
		media.currentTime = 4;
		media.load();
		assert.equal(media.currentTime, 0);
		assert.equal(media.networkState, VirtualHTMLMediaElement.NETWORK_IDLE);
		assert.deepEqual(events, ['play', 'pause']);

		media.src = '';
		media.load();
		assert.equal(media.networkState, VirtualHTMLMediaElement.NETWORK_EMPTY);
		assert.deepEqual(events, ['play', 'pause', 'emptied']);

		media.src = 'https://example.test/next.mp4';
		media.load();
		assert.equal(media.networkState, VirtualHTMLMediaElement.NETWORK_IDLE);
		assert.deepEqual(events, ['play', 'pause', 'emptied']);

		media.removeAttribute('src');
		media.load();
		assert.equal(media.networkState, VirtualHTMLMediaElement.NETWORK_EMPTY);
		assert.deepEqual(events, ['play', 'pause', 'emptied', 'emptied']);
	});

	test('evaluates canPlayType for audio, video, and codec parameters', () => {
		const doc = new VirtualDocument();
		const audio = createHtmlElementForTag(doc, 'audio');
		const video = createHtmlElementForTag(doc, 'video');

		assert.equal(audio.canPlayType(''), '');
		assert.equal(audio.canPlayType('audio/mpeg'), 'probably');
		assert.equal(audio.canPlayType('audio/ogg'), 'maybe');
		assert.equal(audio.canPlayType('video/mp4'), '');
		assert.equal(video.canPlayType('video/mp4'), 'maybe');
		assert.equal(
			video.canPlayType('video/webm; codecs="vp9, opus"'),
			'probably',
		);
		assert.equal(video.canPlayType('video/webm; codecs=""'), '');
		assert.equal(video.canPlayType('video/webm; badparam'), '');
		assert.equal(video.canPlayType('video/webm; codecs="nope"'), '');
	});
});
