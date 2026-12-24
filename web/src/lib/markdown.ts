export interface HastTextLike {
  type: 'text';
  value: string;
}

export interface HastElementLike {
  type: 'element';
  tagName: string;
  properties?: Record<string, unknown>;
  children?: ReadonlyArray<HastNodeLike>;
}

export type HastNodeLike = HastTextLike | HastElementLike | { type: string };

const ALLOWED_LINK_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);
const ALLOWED_IMAGE_PROTOCOLS = new Set(['http:', 'https:']);
const LANGUAGE_CLASS_PATTERN = /^language-([\w#+.-]{1,32})$/i;

/**
 * Sanitizes Markdown link URLs, allowing only absolute http:, https:, and mailto: URLs.
 * Returns null for unsafe protocols (e.g. javascript:, data:, vbscript:, file:) or invalid URLs.
 */
export function sanitizeMarkdownHref(rawHref: string | null | undefined): string | null {
  if (!rawHref) {
    return null;
  }

  const trimmed = rawHref.trim();
  if (trimmed.length === 0) {
    return null;
  }

  // Reject ASCII control characters that browsers may strip when parsing schemes.
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return null;
    }
  }

  try {
    const parsed = new URL(trimmed);
    if (!ALLOWED_LINK_PROTOCOLS.has(parsed.protocol.toLowerCase())) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Sanitizes Markdown image src URLs, allowing only http: and https:.
 */
export function sanitizeMarkdownImageSrc(rawSrc: string | null | undefined): string | null {
  const safe = sanitizeMarkdownHref(rawSrc);
  if (!safe) {
    return null;
  }
  try {
    const parsed = new URL(safe);
    return ALLOWED_IMAGE_PROTOCOLS.has(parsed.protocol.toLowerCase()) ? parsed.href : null;
  } catch {
    return null;
  }
}

/**
 * URL transformer for react-markdown. Enforces protocol allowlists on href and src attributes.
 */
export function transformMarkdownUrl(url: string, key: string): string {
  if (key === 'href') {
    return sanitizeMarkdownHref(url) ?? '';
  }
  if (key === 'src') {
    return sanitizeMarkdownImageSrc(url) ?? '';
  }
  return sanitizeMarkdownHref(url) ?? '';
}

function collectText(nodes: ReadonlyArray<HastNodeLike> | undefined): string {
  if (!nodes || nodes.length === 0) {
    return '';
  }

  let output = '';
  for (const child of nodes) {
    if (child.type === 'text' && 'value' in child && typeof child.value === 'string') {
      output += child.value;
    } else if (child.type === 'element' && 'children' in child) {
      output += collectText(child.children);
    }
  }
  return output;
}

export function extractLanguageFromClassName(className: unknown): string | null {
  const classes = Array.isArray(className)
    ? className.filter((item): item is string => typeof item === 'string')
    : typeof className === 'string'
      ? className.split(/\s+/)
      : [];

  for (const token of classes) {
    const match = LANGUAGE_CLASS_PATTERN.exec(token.trim());
    if (match?.[1]) {
      return match[1].toLowerCase();
    }
  }
  return null;
}

export interface ExtractedCodeBlock {
  code: string;
  language: string | null;
}

/**
 * Extracts raw code text and optional language identifier from a HAST <pre> element.
 */
export function extractCodeBlockFromPreNode(
  node: HastElementLike | undefined,
): ExtractedCodeBlock | null {
  if (!node || node.type !== 'element' || !node.children) {
    return null;
  }

  const codeChild = node.children.find(
    (child): child is HastElementLike =>
      child.type === 'element' && 'tagName' in child && child.tagName === 'code',
  );
  if (!codeChild) {
    return null;
  }

  const rawText = collectText(codeChild.children);
  const code = rawText.endsWith('\n') ? rawText.slice(0, -1) : rawText;
  const language = extractLanguageFromClassName(codeChild.properties?.className);

  return { code, language };
}
