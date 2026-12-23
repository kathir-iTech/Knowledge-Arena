'use client';

import React from 'react';
import { tokenizeRichText } from '@/components/quiz/rich-text-tokens';

const LATEX_SYMBOLS: Record<string, string> = {
  '\\alpha': 'α',
  '\\beta': 'β',
  '\\gamma': 'γ',
  '\\delta': 'δ',
  '\\epsilon': 'ε',
  '\\varepsilon': 'ε',
  '\\zeta': 'ζ',
  '\\eta': 'η',
  '\\theta': 'θ',
  '\\iota': 'ι',
  '\\kappa': 'κ',
  '\\lambda': 'λ',
  '\\mu': 'μ',
  '\\nu': 'ν',
  '\\xi': 'ξ',
  '\\pi': 'π',
  '\\rho': 'ρ',
  '\\sigma': 'σ',
  '\\tau': 'τ',
  '\\phi': 'φ',
  '\\chi': 'χ',
  '\\psi': 'ψ',
  '\\omega': 'ω',
  '\\Gamma': 'Γ',
  '\\Delta': 'Δ',
  '\\Theta': 'Θ',
  '\\Lambda': 'Λ',
  '\\Sigma': 'Σ',
  '\\Phi': 'Φ',
  '\\Omega': 'Ω',
  '\\times': '×',
  '\\cdot': '·',
  '\\div': '÷',
  '\\pm': '±',
  '\\mp': '∓',
  '\\leq': '≤',
  '\\le': '≤',
  '\\geq': '≥',
  '\\ge': '≥',
  '\\neq': '≠',
  '\\ne': '≠',
  '\\approx': '≈',
  '\\equiv': '≡',
  '\\infty': '∞',
  '\\to': '→',
  '\\rightarrow': '→',
  '\\leftarrow': '←',
  '\\Rightarrow': '⇒',
  '\\Leftrightarrow': '⇔',
  '\\sum': '∑',
  '\\prod': '∏',
  '\\int': '∫',
  '\\partial': '∂',
  '\\nabla': '∇',
  '\\in': '∈',
  '\\notin': '∉',
  '\\subset': '⊂',
  '\\subseteq': '⊆',
  '\\cup': '∪',
  '\\cap': '∩',
  '\\forall': '∀',
  '\\exists': '∃',
  '\\degree': '°',
  '\\deg': '°',
  '\\sqrt': '√',
};

const SYMBOL_RE = new RegExp(
  Object.keys(LATEX_SYMBOLS)
    .sort((a, b) => b.length - a.length)
    .map((k) => k.replace(/\\/g, '\\\\'))
    .join('|'),
  'g'
);

function stripDelimiters(raw: string): string {
  const t = raw.trim();
  if (t.startsWith('$$') && t.endsWith('$$') && t.length >= 4) return t.slice(2, -2);
  if (t.startsWith('$') && t.endsWith('$') && t.length >= 2) return t.slice(1, -1);
  if (t.startsWith('\\(') && t.endsWith('\\)')) return t.slice(2, -2);
  if (t.startsWith('\\[') && t.endsWith('\\]')) return t.slice(2, -2);
  return t;
}

function replaceLatexText(input: string): string {
  return input
    .replace(/\\text\{([^{}]+)\}/g, '$1')
    .replace(/\\mathrm\{([^{}]+)\}/g, '$1')
    .replace(/\\mathbf\{([^{}]+)\}/g, '$1')
    .replace(SYMBOL_RE, (match) => LATEX_SYMBOLS[match] ?? match)
    .replace(/\\[,;! ]/g, ' ')
    .replace(/\{([^{}]+)\}/g, '$1');
}

function renderTexNodes(expr: string, keyPrefix = 'm'): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  let remaining = expr;
  let idx = 0;

  while (remaining.length > 0) {
    // 1. \frac{num}{den}
    const fracMatch = remaining.match(/^([\s\S]*?)\\frac\{([^{}]+)\}\{([^{}]+)\}/);
    // 2. \sqrt{arg}
    const sqrtMatch = remaining.match(/^([\s\S]*?)\\sqrt\{([^{}]+)\}/);
    // 3. superscript ^{...} or ^c
    const supMatch = remaining.match(/^([\s\S]*?)\^(?:\{([^{}]+)\}|([A-Za-z0-9+-]))/);
    // 4. subscript _{...} or _c
    const subMatch = remaining.match(/^([\s\S]*?)_(?:\{([^{}]+)\}|([A-Za-z0-9+-]))/);

    const candidates = [
      fracMatch ? { kind: 'frac' as const, lead: fracMatch[1], a: fracMatch[2], b: fracMatch[3], len: fracMatch[0].length } : null,
      sqrtMatch ? { kind: 'sqrt' as const, lead: sqrtMatch[1], a: sqrtMatch[2], b: '', len: sqrtMatch[0].length } : null,
      supMatch ? { kind: 'sup' as const, lead: supMatch[1], a: supMatch[2] ?? supMatch[3], b: '', len: supMatch[0].length } : null,
      subMatch ? { kind: 'sub' as const, lead: subMatch[1], a: subMatch[2] ?? subMatch[3], b: '', len: subMatch[0].length } : null,
    ].filter((c): c is NonNullable<typeof c> => c !== null);

    if (candidates.length === 0) {
      nodes.push(<React.Fragment key={`${keyPrefix}-${idx++}`}>{replaceLatexText(remaining)}</React.Fragment>);
      break;
    }

    candidates.sort((x, y) => x.lead.length - y.lead.length);
    const next = candidates[0];
    if (next.lead) {
      nodes.push(<React.Fragment key={`${keyPrefix}-${idx++}`}>{replaceLatexText(next.lead)}</React.Fragment>);
    }

    if (next.kind === 'frac') {
      nodes.push(
        <span
          key={`${keyPrefix}-${idx++}`}
          className="inline-flex flex-col items-center align-middle mx-0.5 leading-none text-[0.85em]"
        >
          <span className="border-b border-current px-1 pb-0.5">{renderTexNodes(next.a, `${keyPrefix}n${idx}`)}</span>
          <span className="px-1 pt-0.5">{renderTexNodes(next.b, `${keyPrefix}d${idx}`)}</span>
        </span>
      );
    } else if (next.kind === 'sqrt') {
      nodes.push(
        <span key={`${keyPrefix}-${idx++}`} className="inline-flex items-baseline">
          <span aria-hidden="true">√</span>
          <span className="border-t border-current px-0.5">{renderTexNodes(next.a, `${keyPrefix}r${idx}`)}</span>
        </span>
      );
    } else if (next.kind === 'sup') {
      nodes.push(
        <sup key={`${keyPrefix}-${idx++}`} className="text-[0.75em] leading-none">
          {renderTexNodes(next.a, `${keyPrefix}u${idx}`)}
        </sup>
      );
    } else {
      nodes.push(
        <sub key={`${keyPrefix}-${idx++}`} className="text-[0.75em] leading-none">
          {renderTexNodes(next.a, `${keyPrefix}b${idx}`)}
        </sub>
      );
    }

    remaining = remaining.slice(next.len);
  }

  return nodes;
}

export function MathFormula({ tex, block = false }: { tex: string; block?: boolean }) {
  const clean = stripDelimiters(tex);
  const Tag = block ? 'div' : 'span';
  return (
    <Tag
      className={
        block
          ? 'my-1.5 overflow-x-auto rounded-lg bg-muted/40 px-3 py-2 font-serif text-base text-center'
          : 'inline-block overflow-x-auto rounded bg-muted/40 px-1.5 py-0.5 font-serif text-[0.95em] align-baseline'
      }
      aria-label={`math: ${clean}`}
    >
      {renderTexNodes(clean)}
    </Tag>
  );
}

/**
 * Renders inline plain text mixed with `code`, ```code blocks```, $$...$$, or $...$ math segments
 * as pure React nodes (no dangerouslySetInnerHTML).
 */
export function MathText({ text }: { text: string }) {
  const tokens = tokenizeRichText(text);
  return (
    <>
      {tokens.map((tok, i) => {
        if (tok.type === 'math-block') {
          return <MathFormula key={i} tex={tok.value} block />;
        }
        if (tok.type === 'math-inline') {
          return <MathFormula key={i} tex={tok.value} block={false} />;
        }
        if (tok.type === 'codeblock') {
          return (
            <pre
              key={i}
              data-lang={tok.lang || undefined}
              className="my-2 overflow-x-auto rounded-lg border border-border/60 bg-muted/80 px-3 py-2 text-left font-mono text-[0.85em] leading-relaxed"
            >
              <code>{tok.value}</code>
            </pre>
          );
        }
        if (tok.type === 'code') {
          return (
            <code
              key={i}
              className="rounded border border-border/50 bg-muted/80 px-1.5 py-0.5 font-mono text-[0.88em] break-words"
            >
              {tok.value}
            </code>
          );
        }
        return <React.Fragment key={i}>{tok.value}</React.Fragment>;
      })}
    </>
  );
}
