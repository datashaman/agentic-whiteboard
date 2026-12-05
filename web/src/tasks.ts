import { numberText, type Payload } from './api';

export type Lane = 'available' | 'taken' | 'result';

export interface TaskRef {
  id: string;
  issue: string;
}

export function issueOf(payload: Payload): string {
  if (typeof payload.issue === 'string') return payload.issue ? 's:' + payload.issue : '';
  const number = numberText(payload.issue);
  return number ? 'n:' + normalizedIssueNumber(number) : '';
}

function normalizedIssueNumber(number: string): string {
  const sign = number.startsWith('-') ? '-' : '';
  const [mantissa = '', exponent = ''] = number.slice(sign.length).split(/[eE]/);
  const [whole = '', fraction = ''] = mantissa.split('.');
  const digits = (whole + fraction).replace(/^0+/, '');
  if (!digits) return '0';
  let end = digits.length;
  while (digits[end - 1] === '0') end--;
  const significant = sign + digits.slice(0, end);
  const power = shiftExponent(exponent, digits.length - end - fraction.length);

  // Keep ordinary integer issue numbers readable without expanding large exponents.
  if (power.length <= 2) {
    const zeros = Number(power);
    if (zeros >= 0 && zeros <= 20) return significant + '0'.repeat(zeros);
  }
  return significant + 'e' + power;
}

function shiftExponent(exponent: string, offset: number): string {
  const negative = exponent.startsWith('-');
  const digits = exponent.replace(/^[+-]?0*/, '');
  if (digits.length <= 9) return String((negative ? -1 : 1) * Number(digits) + offset);

  if (negative) offset = -offset;
  const suffix: string[] = [];
  let end = digits.length;
  while (end > 0 && offset !== 0) {
    const value = Number(digits[--end]) + offset;
    const digit = (value % 10 + 10) % 10;
    suffix.push(String(digit));
    offset = (value - digit) / 10;
  }
  const adjusted = digits.slice(0, end) + suffix.reverse().join('');
  const magnitude = offset > 0 ? '1' + adjusted : adjusted.replace(/^0+/, '');
  return negative ? '-' + magnitude : magnitude;
}

export function issueLabel(issue: string): string {
  const text = issue.slice(2);
  return issue.startsWith('n:') ? '#' + text : text;
}
