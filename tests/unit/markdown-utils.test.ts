import { describe, expect, it } from 'vitest';
import {
  extractCodeBlockFromPreNode,
  extractLanguageFromClassName,
  sanitizeMarkdownHref,
  sanitizeMarkdownImageSrc,
  transformMarkdownUrl,
} from '../../web/src/lib/markdown.js';

describe('markdown URL sanitization', () => {
  it('allows http, https, and mailto URLs', () => {
    expect(sanitizeMarkdownHref('https://example.com/docs?q=1#top')).toBe(
      'https://example.com/docs?q=1#top',
    );
    expect(sanitizeMarkdownHref('http://localhost:8787/healthz')).toBe(
      'http://localhost:8787/healthz',
    );
    expect(sanitizeMarkdownHref('  HTTPS://Example.COM/path  ')).toBe('https://example.com/path');
    expect(sanitizeMarkdownHref('mailto:team@example.com')).toBe('mailto:team@example.com');
  });

  it('rejects javascript, data, vbscript, file, relative, and control-char URLs', () => {
    expect(sanitizeMarkdownHref('javascript:alert(1)')).toBeNull();
    expect(sanitizeMarkdownHref('JaVaScRiPt:alert(1)')).toBeNull();
    expect(sanitizeMarkdownHref('java\tscript:alert(1)')).toBeNull();
    expect(sanitizeMarkdownHref('java\nscript:alert(1)')).toBeNull();
    expect(sanitizeMarkdownHref('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(sanitizeMarkdownHref('vbscript:msgbox(1)')).toBeNull();
    expect(sanitizeMarkdownHref('file:///etc/passwd')).toBeNull();
    expect(sanitizeMarkdownHref('//evil.example/phish')).toBeNull();
    expect(sanitizeMarkdownHref('/admin/providers')).toBeNull();
    expect(sanitizeMarkdownHref('#section')).toBeNull();
    expect(sanitizeMarkdownHref('')).toBeNull();
    expect(sanitizeMarkdownHref('   ')).toBeNull();
    expect(sanitizeMarkdownHref(undefined)).toBeNull();
    expect(sanitizeMarkdownHref(null)).toBeNull();
  });

  it('restricts image src to http and https only', () => {
    expect(sanitizeMarkdownImageSrc('https://example.com/logo.png')).toBe(
      'https://example.com/logo.png',
    );
    expect(sanitizeMarkdownImageSrc('http://localhost:8787/img.png')).toBe(
      'http://localhost:8787/img.png',
    );
    expect(sanitizeMarkdownImageSrc('mailto:user@example.com')).toBeNull();
    expect(sanitizeMarkdownImageSrc('data:image/svg+xml,<svg onload=alert(1)>')).toBeNull();
    expect(sanitizeMarkdownImageSrc('javascript:alert(1)')).toBeNull();
  });

  it('transforms URLs safely for react-markdown urlTransform', () => {
    expect(transformMarkdownUrl('https://example.com', 'href')).toBe('https://example.com/');
    expect(transformMarkdownUrl('javascript:alert(1)', 'href')).toBe('');
    expect(transformMarkdownUrl('mailto:hi@example.com', 'href')).toBe('mailto:hi@example.com');
    expect(transformMarkdownUrl('mailto:hi@example.com', 'src')).toBe('');
    expect(transformMarkdownUrl('https://example.com/a.png', 'src')).toBe(
      'https://example.com/a.png',
    );
  });
});

describe('markdown code block extraction', () => {
  it('extracts normalized language badges from className', () => {
    expect(extractLanguageFromClassName(['language-TypeScript'])).toBe('typescript');
    expect(extractLanguageFromClassName('hljs language-c++')).toBe('c++');
    expect(extractLanguageFromClassName(['language-c#'])).toBe('c#');
    expect(extractLanguageFromClassName(['other-class'])).toBeNull();
    expect(extractLanguageFromClassName(undefined)).toBeNull();
  });

  it('extracts code text and language from HAST pre > code nodes', () => {
    const result = extractCodeBlockFromPreNode({
      type: 'element',
      tagName: 'pre',
      children: [
        {
          type: 'element',
          tagName: 'code',
          properties: { className: ['language-ts'] },
          children: [{ type: 'text', value: 'const x = 1;\n\nconsole.log(x);\n' }],
        },
      ],
    });

    expect(result).toEqual({
      language: 'ts',
      code: 'const x = 1;\n\nconsole.log(x);',
    });
  });

  it('handles fenced code blocks without a language and non-code pre nodes', () => {
    const plain = extractCodeBlockFromPreNode({
      type: 'element',
      tagName: 'pre',
      children: [
        {
          type: 'element',
          tagName: 'code',
          children: [{ type: 'text', value: 'plain output\n' }],
        },
      ],
    });
    expect(plain).toEqual({ language: null, code: 'plain output' });

    expect(
      extractCodeBlockFromPreNode({
        type: 'element',
        tagName: 'pre',
        children: [{ type: 'text', value: 'raw' }],
      }),
    ).toBeNull();
  });
});
