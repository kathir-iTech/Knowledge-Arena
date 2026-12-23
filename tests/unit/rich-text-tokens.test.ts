import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { tokenizeRichText } from '@/components/quiz/rich-text-tokens';

describe('tokenizeRichText', () => {
  it('renders Java OOP inline backtick identifiers as code tokens without raw backticks', () => {
    const input = 'When `CollegeLibrary` extends `Library`, calling `display()` with `balance = 1000` invokes `wait()`.';
    const tokens = tokenizeRichText(input);

    assert.deepEqual(
      tokens.filter((t) => t.type === 'code').map((t) => t.value),
      ['CollegeLibrary', 'Library', 'display()', 'balance = 1000', 'wait()']
    );
    assert.equal(
      tokens.some((t) => t.value.includes('`')),
      false
    );
  });

  it('keeps inline math and display math intact alongside inline code', () => {
    const input = 'Compute $x^2 + 1$ in `solve(x)` using $$\\frac{a}{b}$$.';
    const tokens = tokenizeRichText(input);

    assert.deepEqual(tokens, [
      { type: 'text', value: 'Compute ' },
      { type: 'math-inline', value: '$x^2 + 1$' },
      { type: 'text', value: ' in ' },
      { type: 'code', value: 'solve(x)' },
      { type: 'text', value: ' using ' },
      { type: 'math-block', value: '$$\\frac{a}{b}$$' },
      { type: 'text', value: '.' },
    ]);
  });

  it('prioritizes inline code over math when code contains dollar signs', () => {
    const input = 'Set `price = $5` and `tax = $1`.';
    const tokens = tokenizeRichText(input);

    assert.deepEqual(
      tokens.filter((t) => t.type === 'code').map((t) => t.value),
      ['price = $5', 'tax = $1']
    );
    assert.equal(tokens.some((t) => t.type === 'math-inline'), false);
  });

  it('parses fenced code blocks with optional language tags', () => {
    const input = 'Output:\n```java\nclass Car extends Vehicle {}\n```\nDone.';
    const tokens = tokenizeRichText(input);

    assert.deepEqual(tokens, [
      { type: 'text', value: 'Output:\n' },
      { type: 'codeblock', lang: 'java', value: 'class Car extends Vehicle {}' },
      { type: 'text', value: '\nDone.' },
    ]);
  });

  it('leaves empty backticks and a truly unmatched backtick as plain text', () => {
    assert.deepEqual(tokenizeRichText('Use `` empty first'), [
      { type: 'text', value: 'Use `` empty first' },
    ]);
    assert.deepEqual(tokenizeRichText('Single ` trailing'), [
      { type: 'text', value: 'Single ` trailing' },
    ]);
  });

  it('preserves potential HTML/script payloads as literal text values', () => {
    const tokens = tokenizeRichText('Check `<script>alert(1)</script>` safely.');
    assert.deepEqual(tokens, [
      { type: 'text', value: 'Check ' },
      { type: 'code', value: '<script>alert(1)</script>' },
      { type: 'text', value: ' safely.' },
    ]);
  });
});
