/**
 * Where a piece of markup handed to document.write stops being complete.
 *
 * Old ad and analytics loaders split one tag over several calls
 * (`document.write('<scr'); document.write('ipt src=...></script>')`, a
 * script whose body and end tag come later, an attribute value cut in the
 * middle). The browser's tokenizer waits for the rest; a fragment parser
 * does not, and would close the tag or drop it. This walks the text with
 * the tokenizer's own states and reports the length of the prefix that can
 * be parsed on its own: everything from the start of an unfinished tag,
 * comment, CDATA section or raw text element (script, style, textarea, ...)
 * is held back for the next call.
 */

const enum State {
	Data,
	TagOpen,
	EndTagOpen,
	TagName,
	BeforeAttributeName,
	AttributeName,
	AfterAttributeName,
	BeforeAttributeValue,
	AttributeValueQuoted,
	AttributeValueUnquoted,
	AfterAttributeValueQuoted,
	SelfClosingStartTag,
	MarkupDeclarationOpen,
	Comment,
	BogusComment,
	CDATASection,
	RawText,
}

const isSpaceCode = (c: number) =>
	c === 32 || c === 9 || c === 10 || c === 12 || c === 13;
const isAlphaCode = (c: number) =>
	(c >= 65 && c <= 90) || (c >= 97 && c <= 122);
// what may follow an end tag name for the tag to count (`</scriptx` is text)
const endsNameCode = (c: number) =>
	c !== c || isSpaceCode(c) || c === 47 || c === 62;

function matchLowerAscii(
	text: string,
	start: number,
	target: string,
): boolean {
	for (let i = 0; i < target.length; i++) {
		const c = text.charCodeAt(start + i);
		const lower = c >= 65 && c <= 90 ? c + 32 : c;
		if (lower !== target.charCodeAt(i)) return false;
	}
	return true;
}

function readRawTextTag(text: string, start: number, end: number): string {
	const len = end - start;
	const c0 = text.charCodeAt(start) | 32;
	switch (len) {
		case 3:
			return c0 === 120 && matchLowerAscii(text, start, 'xmp') ? 'xmp' : '';
		case 5:
			if (c0 === 115) return matchLowerAscii(text, start, 'style') ? 'style' : '';
			if (c0 === 116) return matchLowerAscii(text, start, 'title') ? 'title' : '';
			return '';
		case 6:
			if (c0 === 115)
				return matchLowerAscii(text, start, 'script') ? 'script' : '';
			if (c0 === 105)
				return matchLowerAscii(text, start, 'iframe') ? 'iframe' : '';
			return '';
		case 7:
			return c0 === 110 && matchLowerAscii(text, start, 'noembed')
				? 'noembed'
				: '';
		case 8:
			if (c0 === 116)
				return matchLowerAscii(text, start, 'textarea') ? 'textarea' : '';
			if (c0 === 110) {
				if (matchLowerAscii(text, start, 'noscript')) return 'noscript';
				if (matchLowerAscii(text, start, 'noframes')) return 'noframes';
			}
			return '';
		case 9:
			return c0 === 112 && matchLowerAscii(text, start, 'plaintext')
				? 'plaintext'
				: '';
		default:
			return '';
	}
}

function startsWithIgnoreCase(text: string, at: number, what: string) {
	const len = what.length;
	if (at + len > text.length) return false;
	for (let k = 0; k < len; k++) {
		const c = text.charCodeAt(at + k);
		const lower = c >= 65 && c <= 90 ? c + 32 : c;
		if (lower !== what.charCodeAt(k)) return false;
	}
	return true;
}

/**
 * The length of the leading part of `text` that the browser's tokenizer
 * would have consumed into whole tokens: `text.length` when nothing is left
 * open, otherwise the offset where the unfinished construct begins.
 */
export function completeLength(text: string): number {
	const n = text.length;
	let i = 0;
	// where the construct now being tokenized began
	let anchor = 0;
	let state = State.Data;
	let tagStart = 0;
	let tagName = '';
	let endTag = false;
	let quote = '';
	// the raw text element being read, and the script data escape states
	// (`<!-- <script> ... </script> -->` inside a script is script text)
	let rawTag = '';
	let escaped = false;
	let doubleEscaped = false;

	// the state after the tag just closed by `>`: a raw text element's start
	// tag switches the tokenizer (plaintext never switches back: held whole)
	const afterTag = (): State | null => {
		if (endTag || !tagName) return State.Data;
		if (tagName === 'plaintext') return null;
		rawTag = tagName;
		escaped = false;
		doubleEscaped = false;
		return State.RawText;
	};

	while (i < n) {
		const c = text.charCodeAt(i);
		switch (state) {
			case State.Data: {
				const next = text.indexOf('<', i);
				if (next === -1) return n;
				anchor = next;
				state = State.TagOpen;
				i = next + 1;
				break;
			}
			case State.TagOpen:
				if (c === 33) {
					state = State.MarkupDeclarationOpen;
					i++;
				} else if (c === 47) {
					state = State.EndTagOpen;
					i++;
				} else if (isAlphaCode(c)) {
					state = State.TagName;
					tagStart = i;
					tagName = '';
					endTag = false;
				} else if (c === 63) {
					state = State.BogusComment;
					i++;
				} else state = State.Data;
				break;
			case State.EndTagOpen:
				if (isAlphaCode(c)) {
					state = State.TagName;
					tagStart = i;
					tagName = '';
					endTag = true;
				} else if (c === 62) {
					state = State.Data;
					i++;
				} else state = State.BogusComment;
				break;
			case State.TagName:
				if (isSpaceCode(c)) {
					if (!endTag) tagName = readRawTextTag(text, tagStart, i);
					state = State.BeforeAttributeName;
					i++;
				} else if (c === 47) {
					if (!endTag) tagName = readRawTextTag(text, tagStart, i);
					state = State.SelfClosingStartTag;
					i++;
				} else if (c === 62) {
					if (!endTag) tagName = readRawTextTag(text, tagStart, i);
					i++;
					const next = afterTag();
					if (next === null) return anchor;
					state = next;
				} else {
					i++;
				}
				break;
			case State.BeforeAttributeName:
				if (isSpaceCode(c)) i++;
				else if (c === 47) {
					state = State.SelfClosingStartTag;
					i++;
				} else if (c === 62) {
					i++;
					const next = afterTag();
					if (next === null) return anchor;
					state = next;
				} else state = State.AttributeName;
				break;
			case State.AttributeName:
				if (isSpaceCode(c) || c === 47 || c === 62)
					state = State.AfterAttributeName;
				else if (c === 61) {
					state = State.BeforeAttributeValue;
					i++;
				} else i++;
				break;
			case State.AfterAttributeName:
				if (isSpaceCode(c)) i++;
				else if (c === 47) {
					state = State.SelfClosingStartTag;
					i++;
				} else if (c === 61) {
					state = State.BeforeAttributeValue;
					i++;
				} else if (c === 62) {
					i++;
					const next = afterTag();
					if (next === null) return anchor;
					state = next;
				} else state = State.AttributeName;
				break;
			case State.BeforeAttributeValue:
				if (isSpaceCode(c)) i++;
				else if (c === 34 || c === 39) {
					quote = c === 34 ? '"' : "'";
					state = State.AttributeValueQuoted;
					i++;
				} else if (c === 62) {
					i++;
					const next = afterTag();
					if (next === null) return anchor;
					state = next;
				} else state = State.AttributeValueUnquoted;
				break;
			case State.AttributeValueQuoted: {
				const end = text.indexOf(quote, i);
				if (end === -1) return anchor;
				state = State.AfterAttributeValueQuoted;
				i = end + 1;
				break;
			}
			case State.AttributeValueUnquoted:
				if (isSpaceCode(c)) {
					state = State.BeforeAttributeName;
					i++;
				} else if (c === 62) {
					i++;
					const next = afterTag();
					if (next === null) return anchor;
					state = next;
				} else i++;
				break;
			case State.AfterAttributeValueQuoted:
				if (isSpaceCode(c)) {
					state = State.BeforeAttributeName;
					i++;
				} else if (c === 47) {
					state = State.SelfClosingStartTag;
					i++;
				} else if (c === 62) {
					i++;
					const next = afterTag();
					if (next === null) return anchor;
					state = next;
				} else state = State.BeforeAttributeName;
				break;
			case State.SelfClosingStartTag:
				if (c === 62) {
					i++;
					const next = afterTag();
					if (next === null) return anchor;
					state = next;
				} else state = State.BeforeAttributeName;
				break;
			case State.MarkupDeclarationOpen: {
				// just past `<!`: a comment, a doctype, a CDATA section (held to
				// its `]]>` whether or not the parser is in foreign content; the
				// bogus comment it would be otherwise ends inside that anyway), or
				// a bogus comment. Too few characters to tell is incomplete.
				if (c === 45 && text.charCodeAt(i + 1) === 45) {
					i += 2;
					state = State.Comment;
				} else if (startsWithIgnoreCase(text, i, 'doctype')) {
					i += 7;
					state = State.BogusComment;
				} else if (startsWithIgnoreCase(text, i, '[cdata[')) {
					i += 7;
					state = State.CDATASection;
				} else if (text.length - i < 7) {
					const rest = text.slice(i).toLowerCase();
					if (
						'--'.startsWith(rest) ||
						'doctype'.startsWith(rest) ||
						'[cdata['.startsWith(rest)
					)
						return anchor;
					state = State.BogusComment;
				} else state = State.BogusComment;
				break;
			}
			case State.BogusComment: {
				const end = text.indexOf('>', i);
				if (end === -1) return anchor;
				i = end + 1;
				state = State.Data;
				break;
			}
			case State.Comment: {
				// ends at the first `>` preceded by `--` or `--!`, the opener's
				// dashes included (`<!-->` and `<!--->` are whole comments)
				let j = text.indexOf('>', i);
				while (j !== -1) {
					if (
						(j - anchor >= 4 &&
							text.charCodeAt(j - 1) === 45 &&
							text.charCodeAt(j - 2) === 45) ||
						(j - anchor >= 5 &&
							text.charCodeAt(j - 1) === 33 &&
							text.charCodeAt(j - 2) === 45 &&
							text.charCodeAt(j - 3) === 45)
					)
						break;
					j = text.indexOf('>', j + 1);
				}
				if (j === -1) return anchor;
				i = j + 1;
				state = State.Data;
				break;
			}
			case State.CDATASection: {
				const end = text.indexOf(']]>', i);
				if (end === -1) return anchor;
				i = end + 3;
				state = State.Data;
				break;
			}
			case State.RawText: {
				if (c !== 60) {
					if (rawTag === 'script' && escaped) {
						const nextLt = text.indexOf('<', i);
						const nextEnd = text.indexOf('-->', i);
						if (nextEnd !== -1 && (nextLt === -1 || nextEnd < nextLt)) {
							escaped = false;
							doubleEscaped = false;
							i = nextEnd + 3;
						} else if (nextLt !== -1) {
							i = nextLt;
						} else {
							return anchor;
						}
					} else {
						const nextLt = text.indexOf('<', i);
						if (nextLt === -1) return anchor;
						i = nextLt;
					}
					break;
				}
				if (rawTag === 'script') {
					if (!escaped && text.startsWith('<!--', i)) {
						escaped = true;
						i += 4;
						break;
					}
					if (
						escaped &&
						!doubleEscaped &&
						startsWithIgnoreCase(text, i, '<script') &&
						endsNameCode(text.charCodeAt(i + 7))
					) {
						doubleEscaped = true;
						i += 7;
						break;
					}
				}
				if (
					text.charCodeAt(i + 1) === 47 &&
					startsWithIgnoreCase(text, i + 2, rawTag) &&
					endsNameCode(text.charCodeAt(i + 2 + rawTag.length))
				) {
					if (doubleEscaped) {
						// `</script>` inside the double escape is script text
						doubleEscaped = false;
						i += 2 + rawTag.length;
						break;
					}
					i += 2 + rawTag.length;
					tagName = rawTag;
					endTag = true;
					state = State.TagName;
					break;
				}
				i++;
				break;
			}
		}
	}

	// text is complete as it stands: a character reference cut in two
	// (`&am` + `p;`) is not held, since the browser emits `Q&A` where it is
	// written and holding `&A` would move it behind the rest of the page
	return state === State.Data ? n : anchor;
}
