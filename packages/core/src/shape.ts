/**
 * Shapes: the right-hand side of a contract declaration.
 *
 *   contract:PaymentConfig.retryCount=number
 *   contract:PaymentStatus=enum(pending,settled,failed)
 *   error:PAYMENT_TIMEOUT=code(504)
 *   config:FEATURE_RETRY=bool
 *
 * Five forms, fixed. Adding a sixth is a design change, like adding an
 * operation: the comparison below is exhaustive over the forms, and a form
 * with no row in the table fails the tests rather than quietly returning `ok`.
 *
 * Pure. No I/O, and no model call: "are these two types the same?" is decided
 * by a table so that two agents on two machines get the same answer, and so
 * that a benchmark number means something.
 */

/** The shape forms. Exactly five. */
export const SHAPE_FORMS = ['string', 'number', 'bool', 'enum', 'code'] as const;

export type ShapeForm = (typeof SHAPE_FORMS)[number];

/** Forms whose declaration is the form name alone. */
export type PrimitiveForm = Extract<ShapeForm, 'string' | 'number' | 'bool'>;

export interface PrimitiveShape {
  readonly form: PrimitiveForm;
  /** Canonical rendering, used in every message. */
  readonly rendered: string;
}

export interface EnumShape {
  readonly form: 'enum';
  /** Members, lowercased, de-duplicated, sorted. A set, not a sequence. */
  readonly members: readonly string[];
  readonly rendered: string;
}

export interface CodeShape {
  readonly form: 'code';
  readonly code: number;
  readonly rendered: string;
}

export type ContractShape = PrimitiveShape | EnumShape | CodeShape;

/**
 * Spellings that are the same shape. Fixed and small: this table turns a
 * trivial difference in wording into agreement, which is the common case when
 * two agents read the same existing type and describe it in their own words.
 */
export const SHAPE_ALIASES: Readonly<Record<string, PrimitiveForm>> = Object.freeze({
  string: 'string',
  str: 'string',
  number: 'number',
  num: 'number',
  int: 'number',
  integer: 'number',
  float: 'number',
  bool: 'bool',
  boolean: 'bool',
});

const SHAPE_FORMS_LIST = 'number | string | bool | enum(a,b,c) | code(nnn)';

export class ShapeParseError extends Error {
  readonly raw: string;
  /** A concrete repair instruction, handed straight back to the agent. */
  readonly hint: string;

  constructor(raw: string, message: string, hint: string) {
    super(message);
    this.name = 'ShapeParseError';
    this.raw = raw;
    this.hint = hint;
  }
}

/**
 * True when this right-hand side looks like a shape rather than an operation.
 * The caller decides by the rule in `scope.ts`: an operation if it is one of
 * the six, a shape otherwise. This only answers whether a shape is parseable,
 * so a misspelled shape still reaches the agent as a shape error with a hint
 * instead of as "unknown operation".
 */
export function looksLikeShape(raw: string): boolean {
  const text = raw.trim().toLowerCase();
  if (text in SHAPE_ALIASES) return true;
  return /^(enum|code)\s*\(/.test(text);
}

/** Parses a shape, or throws `ShapeParseError` with a hint. */
export function parseShape(raw: string): ContractShape {
  const text = (raw ?? '').trim();
  if (text === '') {
    throw new ShapeParseError(
      String(raw),
      'shape is empty',
      `Name the shape after =. One of: ${SHAPE_FORMS_LIST}`,
    );
  }

  const lower = text.toLowerCase();

  const primitive = SHAPE_ALIASES[lower];
  if (primitive !== undefined) {
    return Object.freeze({ form: primitive, rendered: primitive });
  }

  const call = /^([A-Za-z]+)\s*\((.*)\)$/.exec(text);
  if (call === null) {
    throw new ShapeParseError(
      text,
      `unknown shape "${text}"`,
      `Shape must be one of: ${SHAPE_FORMS_LIST}`,
    );
  }

  const name = call[1]!.toLowerCase();
  const args = call[2]!.trim();

  if (name === 'enum') {
    const members = args
      .split(',')
      .map((member) => member.trim().toLowerCase())
      .filter((member) => member.length > 0);
    if (members.length === 0) {
      throw new ShapeParseError(
        text,
        'enum has no members',
        'List the members: enum(pending,settled,failed). An empty enum would agree with every other enum, which is worse than a parse error.',
      );
    }
    // A set: order is not significant and duplicates collapse, so
    // enum(b,a) and enum(a,b,a) are one declaration.
    const unique = [...new Set(members)].sort();
    return Object.freeze({
      form: 'enum',
      members: Object.freeze(unique),
      rendered: `enum(${unique.join(',')})`,
    });
  }

  if (name === 'code') {
    if (!/^\d+$/.test(args)) {
      throw new ShapeParseError(
        text,
        `code must be a number, got "${args}"`,
        'Write the numeric code: code(504)',
      );
    }
    const code = Number(args);
    return Object.freeze({ form: 'code', code, rendered: `code(${code})` });
  }

  throw new ShapeParseError(
    text,
    `unknown shape "${name}(...)"`,
    `Shape must be one of: ${SHAPE_FORMS_LIST}`,
  );
}

export type ShapeComparison =
  /** The same shape. Two agents agreeing is not a conflict. */
  | { readonly outcome: 'identical' }
  /** Different families: number against string, bool against enum. */
  | { readonly outcome: 'type-mismatch' }
  /** Both enums, different member sets. Carries the symmetric difference. */
  | {
      readonly outcome: 'enum-divergence';
      readonly onlyA: readonly string[];
      readonly onlyB: readonly string[];
    }
  /** Same family, different parameters: code(504) against code(500). */
  | { readonly outcome: 'parameter-divergence' };

/**
 * Compares two shapes. Total over all form pairs, symmetric by construction
 * (`enum-divergence` swaps its two lists with its arguments and nothing else
 * depends on order), and free of I/O.
 *
 * The precedence is fixed and documented, so two agents comparing one pair of
 * declarations always get the same rule id and not merely the same verdict —
 * a rule id is what lands in the event log and in a benchmark table:
 *
 *   1. identical renderings            -> identical
 *   2. different forms                 -> type-mismatch
 *   3. both enum, members differ       -> enum-divergence
 *   4. same form, parameters differ    -> parameter-divergence
 */
export function compareShapes(a: ContractShape, b: ContractShape): ShapeComparison {
  if (a.rendered === b.rendered) return Object.freeze({ outcome: 'identical' as const });

  if (a.form !== b.form) return Object.freeze({ outcome: 'type-mismatch' as const });

  if (a.form === 'enum' && b.form === 'enum') {
    const bMembers = new Set(b.members);
    const aMembers = new Set(a.members);
    return Object.freeze({
      outcome: 'enum-divergence' as const,
      onlyA: Object.freeze(a.members.filter((member) => !bMembers.has(member))),
      onlyB: Object.freeze(b.members.filter((member) => !aMembers.has(member))),
    });
  }

  return Object.freeze({ outcome: 'parameter-divergence' as const });
}

/** Every ordered pair of shape forms. Used by the exhaustiveness test. */
export function shapeFormPairs(): ReadonlyArray<readonly [ShapeForm, ShapeForm]> {
  const out: Array<readonly [ShapeForm, ShapeForm]> = [];
  for (const a of SHAPE_FORMS) for (const b of SHAPE_FORMS) out.push([a, b] as const);
  return out;
}

/** A sample declaration of each form, so a test can walk every pair. */
export function sampleShape(form: ShapeForm): ContractShape {
  switch (form) {
    case 'string':
      return parseShape('string');
    case 'number':
      return parseShape('number');
    case 'bool':
      return parseShape('bool');
    case 'enum':
      return parseShape('enum(pending,settled)');
    case 'code':
      return parseShape('code(504)');
  }
}
