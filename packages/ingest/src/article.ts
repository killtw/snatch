import { Readability } from '@mozilla/readability';
import { JSDOM } from 'jsdom';
import sanitizeHtml from 'sanitize-html';
import TurndownService from 'turndown';
import { documentLimit } from './transport.js';

const maxElements = 35_000;
const minArticleCharacters = 200;
const allowedSchemes = ['http', 'https'];

function originalUrl(value: string | undefined, base?: URL): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value, base);
    if (allowedSchemes.includes(url.protocol.slice(0, -1)) && !url.username && !url.password) return url.href;
  } catch {
    return undefined;
  }
}

function escapeHtmlText(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function markdownUrl(value: string): string {
  return value.replaceAll('(', '%28').replaceAll(')', '%29').replaceAll('\\', '%5C')
    .replaceAll('<', '%3C').replaceAll('>', '%3E').replaceAll('&', '&amp;');
}

function toMarkdown(html: string): string {
  const markdown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
  const escapeMarkdown = markdown.escape.bind(markdown);
  markdown.escape = (value) => escapeMarkdown(escapeHtmlText(value));
  markdown.addRule('safeLink', {
    filter: 'a',
    replacement: (content, node) => {
      const href = node.getAttribute('href');
      return href ? '[' + content + '](' + markdownUrl(href) + ')' : content;
    },
  });
  markdown.addRule('safeImage', {
    filter: 'img',
    replacement: (_, node) => {
      const source = node.getAttribute('src');
      if (!source) return '';
      const alt = markdown.escape((node.getAttribute('alt') ?? '').replace(/\s+/g, ' '));
      return '![' + alt + '](' + markdownUrl(source) + ')';
    },
  });
  markdown.addRule('safePreformattedText', {
    filter: 'pre',
    replacement: (_, node) => {
      const text = node.textContent ?? '';
      let fenceLength = 3;
      for (const run of text.matchAll(/~+/g)) fenceLength = Math.max(fenceLength, run[0].length + 1);
      const fence = '~'.repeat(fenceLength);
      return '\n\n' + fence + '\n' + text + '\n' + fence + '\n\n';
    },
  });
  return markdown.turndown(html);
}

export function isHtml(contentType: string | undefined): boolean {
  return !contentType || /^\s*(?:text\/html|application\/xhtml\+xml)\s*(?:;|$)/i.test(contentType);
}

function cleanHtml(source: string, url?: URL): string {
  return sanitizeHtml(source, {
    allowedTags: [...sanitizeHtml.defaults.allowedTags, 'img'],
    allowedAttributes: { a: ['href', 'rel'], img: ['src', 'alt', 'referrerpolicy'], ol: ['start'], td: ['colspan', 'rowspan'], th: ['colspan', 'rowspan'] },
    allowedSchemes,
    allowProtocolRelative: false,
    nonTextTags: ['script', 'style', 'textarea', 'option', 'xmp', 'iframe', 'object', 'svg', 'math'],
    transformTags: {
      a: (tagName, { href }) => {
        const target = originalUrl(href, url);
        const attribs: Record<string, string> = target ? { href: target, rel: 'noopener noreferrer' } : {};
        return { tagName, attribs };
      },
      img: (tagName, { src, alt }) => {
        const target = originalUrl(src, url);
        const attribs: Record<string, string> = target ? { src: target, alt: alt ?? '', referrerpolicy: 'no-referrer' } : {};
        return { tagName, attribs };
      },
    },
    exclusiveFilter: ({ tag, attribs }) => tag === 'img' && !attribs.src,
    nestingLimit: 80,
  });
}

export function sanitizeContent(source: string, base?: URL) {
  const html = cleanHtml(source, base);
  return { html, markdown: toMarkdown(html) };
}

export function extractArticle(source: string | Buffer, url: URL, contentType?: string) {
  // No resource loader or script execution is enabled in the extraction DOM.
  const dom = new JSDOM(source, { url: url.href, contentType: contentType?.replace(/application\/xhtml\+xml/i, 'text/html') });
  try {
    const document = dom.window.document;
    const pageTitle = document.title.trim().slice(0, 512);
    document.querySelectorAll('base').forEach((element) => element.remove());
    const article = new Readability(document, { maxElemsToParse: maxElements }).parse();
    const title = article?.title?.trim().slice(0, 512) || pageTitle;
    if (!article?.content || Buffer.byteLength(article.content) > documentLimit) return { title };
    const html = cleanHtml(article.content, url);
    if (Buffer.byteLength(html) > documentLimit) return { title };
    const cleaned = JSDOM.fragment(html);
    const text = (cleaned.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (text.length < minArticleCharacters) return { title };
    const markdown = toMarkdown(html);
    if (Buffer.byteLength(markdown) > documentLimit) return { title };
    return { title, content: { html, markdown } };
  } finally {
    dom.window.close();
  }
}
