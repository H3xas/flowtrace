/**
 * The key two spellings of one closed generic type share.
 *
 * A registration, a class declaration and a constructor parameter each write the same type
 * their own way -- `IHandler<A,B>`, `IHandler<A, B>`, `IHandler< A , B >` -- and the walk
 * matches them by identity, so the identity must not depend on spacing. The key keeps what
 * does change the type: the order and number of the type arguments, the case of every name
 * and every namespace qualifier. It never resolves a name, so `Ports.IHandler<A>` and
 * `IHandler<A>` stay two types.
 *
 * Only a complete type reads. A list that is cut short, empty, or not a type at all gives no
 * key, so a malformed registration or declaration can never stand for a match.
 */

const WORD = /[A-Za-z_]\w*/y;

function skipSpace(text, at) {
  let next = at;
  while (next < text.length && /\s/.test(text[next])) next += 1;
  return next;
}

function readWord(text, at) {
  WORD.lastIndex = at;
  const match = WORD.exec(text);
  return match ? match[0] : null;
}

/** One type read from `start`: its key, where it ends and whether it carries an argument list. */
function readType(text, start) {
  let at = skipSpace(text, start);
  let name = '';
  for (;;) {
    const word = readWord(text, at);
    if (word === null) return null;
    name += word;
    at = skipSpace(text, at + word.length);
    if (text[at] !== '.') break;
    name += '.';
    at = skipSpace(text, at + 1);
  }

  let key = name;
  let generic = false;
  if (text[at] === '<') {
    const args = [];
    at += 1;
    for (;;) {
      const arg = readType(text, at);
      if (arg === null) return null;
      args.push(arg.key);
      at = skipSpace(text, arg.end);
      if (text[at] === ',') {
        at += 1;
      } else if (text[at] === '>') {
        at += 1;
        break;
      } else {
        return null;
      }
    }
    key += `<${args.join(', ')}>`;
    generic = true;
    at = skipSpace(text, at);
  }

  for (;;) {
    if (text[at] === '?') {
      key += '?';
      at = skipSpace(text, at + 1);
    } else if (text[at] === '[') {
      let commas = 0;
      at = skipSpace(text, at + 1);
      while (text[at] === ',') {
        commas += 1;
        at = skipSpace(text, at + 1);
      }
      if (text[at] !== ']') return null;
      key += `[${','.repeat(commas)}]`;
      at = skipSpace(text, at + 1);
    } else {
      break;
    }
  }
  return { key, end: at, generic };
}

/**
 * The key of `text` when it is one complete closed generic type -- a name, with an optional
 * namespace qualifier, and a non-empty list of complete type arguments -- or null for a plain
 * name, an open or malformed list, or anything else.
 */
export function closedTypeKey(text) {
  const source = String(text ?? '');
  const parsed = readType(source, 0);
  if (parsed === null || !parsed.generic || !parsed.key.endsWith('>')) return null;
  return skipSpace(source, parsed.end) === source.length ? parsed.key : null;
}

/** The type name before the argument list, namespace qualifier removed: `Ports.IFoo<A>` gives `IFoo`. */
export function closedTypeName(key) {
  const head = String(key).split('<')[0];
  return head.slice(head.lastIndexOf('.') + 1);
}
