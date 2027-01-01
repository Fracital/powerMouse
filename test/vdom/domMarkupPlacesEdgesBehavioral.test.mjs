import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadMarkupPlaces() {
	const built = await esbuild.build({
		entryPoints: ['src/inject/dom/markupPlaces.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(built.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

test('markupScriptSite, codePlace, and handlerPlace skip comments/rawtext and decode entities', async () => {
	const { markupScriptSite, codePlace, handlerPlace } =
		await loadMarkupPlaces();

	const markup = [
		'<!doctype html>',
		'<!-- <script>ignored()</script> -->',
		'<script>real()\r\nline2()</script>',
		'<textarea><button onclick="fake()"></button></textarea>',
		'<button onclick="run(&quot;ok&quot;)">go</button>',
	].join('\n');

	const client = {
		markupSoFar: markup,
		url: { url: new URL('https://a.test/p?q=1#frag') },
	};

	const site = markupScriptSite(client, 'real()\nline2()');
	assert.deepEqual(site, ['https://a.test/p', 3, 9]);

	const place = codePlace(client, 'real()\nline2()');
	assert.deepEqual(place, [2, 8]);

	const handler = handlerPlace(client, 'onclick', 'run("ok")');
	assert.deepEqual(handler, [5, 38]);

	// Missing script returns undefined.
	assert.equal(markupScriptSite(client, 'nonexistent()'), undefined);
});
