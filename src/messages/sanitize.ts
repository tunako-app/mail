import sanitize from 'sanitize-html';

const TAGS = [
  ...sanitize.defaults.allowedTags,
  'img',
  'h1',
  'h2',
  'u',
  's',
  'font',
  'center',
  'span',
  'div',
  'table',
  'thead',
  'tbody',
  'tr',
  'td',
  'th',
];

/**
 * The HTML of a received message made safe to show: no script, no style sheet, no form, links open in a new tab
 * with no referrer. Remote images are removed (and `blocked` says so) until the reader allows them, which also
 * stops any tracking pixel from telling the sender the message was opened. Images inside the message (`cid:`
 * and `data:`) are kept: they load nothing.
 */
export function cleanHtml(html: string, showImages: boolean): { html: string; blocked: boolean } {
  let blocked = false;
  const out = sanitize(html, {
    allowedTags: TAGS,
    allowedAttributes: {
      a: ['href', 'name', 'title'],
      img: ['src', 'alt', 'width', 'height'],
      '*': ['style', 'align', 'dir', 'colspan', 'rowspan'],
    },
    allowedSchemes: ['http', 'https', 'mailto', 'tel'],
    allowedSchemesByTag: { img: ['http', 'https', 'data', 'cid'] },
    allowedStyles: {
      '*': {
        color: [/^[#\w(),.% -]+$/],
        'background-color': [/^[#\w(),.% -]+$/],
        'text-align': [/^(left|right|center|justify)$/],
        'font-weight': [/^\w+$/],
        'font-size': [/^[\d.]+(px|pt|em|%)$/],
      },
    },
    transformTags: {
      a: sanitize.simpleTransform('a', { target: '_blank', rel: 'noopener noreferrer nofollow' }),
    },
    exclusiveFilter: (frame) => {
      if (frame.tag !== 'img') return false;
      const src = frame.attribs.src ?? '';
      if (/^https?:/i.test(src) && !showImages) {
        blocked = true;
        return true;
      }
      return !src;
    },
  });
  return { html: out, blocked };
}

/** What a draft carries as HTML: the same cleaning, remote images allowed (the author chose them). */
export const cleanDraft = (html: string): string => cleanHtml(html, true).html;

/** The plain-text alternative of an HTML body, for the message and for the preview. */
export function toText(html: string): string {
  return sanitize(html.replace(/<(br|\/p|\/div|\/li|\/tr)\s*\/?>/gi, '\n'), {
    allowedTags: [],
    allowedAttributes: {},
  })
    .replace(/&nbsp;/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
