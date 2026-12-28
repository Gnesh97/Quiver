// Whether a shell command reads a secret file or writes into one. It follows quoting only as far as
// telling a command word from text, and one argument from the next.

const READERS = new Set(["tee", "set-content", "out-file", "cat", "type", "get-content", "read-file", "head", "tail", "sed", "copy", "cp", "open"]);
const SHELLS = new Set(["powershell", "pwsh", "cmd", "bash", "sh", "zsh"]);
const SCRIPT_FLAG = /^(?:-command|-[a-z]*c|\/c)$/i;
// In a command, `process.env` is a property read by code. After a path separator it is a file.
const SECRET_FILE = /(?:(?<!(?<![\\/])\b(?:process|import\.meta|Deno))\.env(?:\.[\w.-]+)?|\.pem|\.key)(?=$|:)/i;

// A quoted piece, a redirect, what ends a command, what only ends a word, or plain text. The two ways
// into a double-quoted piece must not overlap, or an unmatched quote takes exponential time.
const TOKEN = /"((?:\\[\s\S]|[^"\\])*)"|'([^']*)'|((?<![=-])>{1,2})|([;|&\r\n]+)|((?:[^\S\r\n]|[(){}<,])+)|([^"';|&\s(){}<>,=-]+|[\s\S])/g;

/** Where the `)` that closes a substitution is, passing over brackets inside its own quotes. */
function closing(text: string, from: number): number {
  let open = 1;
  let quote = "";
  for (let at = from; at < text.length; at++) {
    const char = text[at]!;
    if (quote) quote = char === quote ? "" : quote;
    else if (char === "'" || char === '"') quote = char;
    else if (char === "(") open++;
    else if (char === ")" && --open === 0) return at;
  }
  return text.length;
}

/**
 * The commands a shell runs inside a double-quoted string: `$(...)`, and backticks outside PowerShell,
 * where a backtick escapes instead. Each is read on its own, so its quotes are its own.
 */
function substitutions(text: string, powershell: boolean): string[] {
  const found: string[] = [];
  for (let at = 0; at < text.length; at++) {
    if (text[at] === (powershell ? "`" : "\\")) at++;
    else if (text.startsWith("$(", at)) {
      const end = closing(text, at + 2);
      found.push(text.slice(at + 2, end));
      at = end;
    } else if (text[at] === "`") {
      const end = text.indexOf("`", at + 1);
      if (end < 0) continue;
      found.push(text.slice(at + 1, end));
      at = end;
    }
  }
  return found;
}

interface Word {
  text: string;
  /** Any part of it was quoted, so it is not read as a command name. */
  quoted: boolean;
  /** The target of ">" or ">>". */
  redirect: boolean;
  /** What stood between double quotes, where a shell still runs substitutions. */
  expanded: string[];
}

function commands(script: string): Word[][] {
  const all: Word[][] = [[]];
  let word: Word | null = null;
  let redirect = false;
  const end = () => {
    if (word) {
      all.at(-1)!.push(word);
      redirect = false;
    }
    word = null;
  };
  for (const [, double, single, arrow, separator, space, plain] of script.matchAll(TOKEN)) {
    if (separator !== undefined) {
      end();
      redirect = false;
      all.push([]);
    } else if (arrow !== undefined) {
      end();
      redirect = true;
    } else if (space !== undefined) {
      end();
    } else {
      word ??= { text: "", quoted: false, redirect, expanded: [] };
      if (double !== undefined) word.expanded.push(double);
      word.quoted ||= plain === undefined;
      word.text += double?.replace(/\\(["\\])/g, "$1") ?? single ?? plain;
    }
  }
  end();
  return all;
}

const programName = (path: string) => path.split(/[\\/]/).pop()!.toLowerCase().replace(/\.exe$/, "");

export function readsSecretFile(script: string, depth = 0, powershell = false): boolean {
  return commands(script).some((words) => {
    const program = words.length > 0 ? programName(words[0]!.text) : "";
    let reading = false;
    return words.some((word, index) => {
      if ((word.redirect || reading) && SECRET_FILE.test(word.text)) return true;
      reading ||= !word.quoted && READERS.has(programName(word.text));
      if (depth >= 3) return false;
      // The script handed to another shell is a command of its own, in that shell's dialect.
      if (SHELLS.has(program) && index > 0 && SCRIPT_FLAG.test(words[index - 1]!.text) && word.quoted) {
        return readsSecretFile(word.text, depth + 1, program === "powershell" || program === "pwsh");
      }
      return word.expanded.some((text) => substitutions(text, powershell).some((run) => readsSecretFile(run, depth + 1, powershell)));
    });
  });
}
