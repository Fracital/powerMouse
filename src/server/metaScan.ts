// Scans HTML markup for real `<meta>` start tags while skipping comments,
// quoted attribute values, and `<script>` / `<style>` raw text elements.
export function collectMetaTags(markup: string): string[] {
	const tags: string[] = [];
	const len = markup.length;
	let lower: string | null = null;
	let i = 0;
	while (i < len) {
		const lt = markup.indexOf('<', i);
		if (lt === -1) break;
		if (markup.startsWith('<!--', lt)) {
			const end = markup.indexOf('-->', lt + 4);
			if (end === -1) break;
			i = end + 3;
			continue;
		}
		const c1 = markup.charCodeAt(lt + 1);
		if (!((c1 >= 65 && c1 <= 90) || (c1 >= 97 && c1 <= 122))) {
			i = lt + 1;
			continue;
		}
		let nameEnd = lt + 2;
		while (nameEnd < len) {
			const c = markup.charCodeAt(nameEnd);
			if (
				(c >= 65 && c <= 90) ||
				(c >= 97 && c <= 122) ||
				(c >= 48 && c <= 57) ||
				c === 45
			) {
				nameEnd++;
			} else {
				break;
			}
		}
		const tagName = markup.slice(lt + 1, nameEnd).toLowerCase();
		let j = nameEnd;
		let quote = 0;
		while (j < len) {
			const c = markup.charCodeAt(j);
			if (quote !== 0) {
				if (c === quote) quote = 0;
			} else if (c === 34 || c === 39) {
				quote = c;
			} else if (c === 62) {
				break;
			}
			j++;
		}
		if (j >= len) break;
		if (tagName === 'meta') {
			tags.push(markup.slice(lt, j + 1));
			i = j + 1;
			continue;
		}
		if (tagName === 'script' || tagName === 'style') {
			if (lower === null) lower = markup.toLowerCase();
			const closeTag = `</${tagName}`;
			let search = j + 1;
			let next = len;
			while (search < len) {
				const idx = lower.indexOf(closeTag, search);
				if (idx === -1) break;
				const after = markup.charCodeAt(idx + closeTag.length);
				if (
					after === 62 ||
					after === 32 ||
					after === 9 ||
					after === 10 ||
					after === 12 ||
					after === 13 ||
					after === 47
				) {
					const closeEnd = markup.indexOf('>', idx + closeTag.length);
					next = closeEnd === -1 ? len : closeEnd + 1;
					break;
				}
				search = idx + closeTag.length;
			}
			i = next;
			continue;
		}
		i = j + 1;
	}
	return tags;
}

const isMetaWs = (c: number): boolean =>
	c === 32 || c === 9 || c === 10 || c === 12 || c === 13;

// Reads the first attribute matching lowercase `name` on a `<meta ...>` start
// tag without matching attribute-like text nested inside quoted values.
export function metaAttr(tag: string, name: string): string | null {
	const len = tag.length;
	let i = 5; // skip '<meta'
	while (i < len) {
		while (i < len && isMetaWs(tag.charCodeAt(i))) i++;
		if (i >= len || tag.charCodeAt(i) === 62) break;
		if (tag.charCodeAt(i) === 47) {
			i++;
			continue;
		}
		const nameStart = i;
		while (i < len) {
			const c = tag.charCodeAt(i);
			if (isMetaWs(c) || c === 61 || c === 62 || c === 47) break;
			i++;
		}
		const attrName = tag.slice(nameStart, i).toLowerCase();
		while (i < len && isMetaWs(tag.charCodeAt(i))) i++;
		let value = '';
		if (i < len && tag.charCodeAt(i) === 61) {
			i++;
			while (i < len && isMetaWs(tag.charCodeAt(i))) i++;
			if (i < len) {
				const q = tag.charCodeAt(i);
				if (q === 34 || q === 39) {
					i++;
					const valStart = i;
					while (i < len && tag.charCodeAt(i) !== q) i++;
					value = tag.slice(valStart, i);
					if (i < len) i++;
				} else {
					const valStart = i;
					while (
						i < len &&
						!isMetaWs(tag.charCodeAt(i)) &&
						tag.charCodeAt(i) !== 62
					) {
						i++;
					}
					value = tag.slice(valStart, i);
				}
			}
		}
		if (attrName === name) return value;
	}
	return null;
}
