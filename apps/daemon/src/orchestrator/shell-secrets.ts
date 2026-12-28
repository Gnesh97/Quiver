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

/** The commands a shell runs inside a double-quoted string: `$(...)` and backticks, unless escaped. */
function substitutions(text: string): string[] {
  const found = [...text.matchAll(/(?<!\\)`([^`]*)`/g)].map((match) => match[1]!);
  for (const { index } of text.matchAll(/(?<!\\)\$\(/g)) {
    let open = 1;
    let end = index + 2;
    for (; end < text.length && open > 0; end++) open += text[end] === "(" ? 1 : text[end] === ")" ? -1 : 0;
    found.push(text.slice(index + 2, open === 0 ? end - 1 : end));
  }
  return found;
}

interface Word {
  text: string;
  /** Any part of it was quoted, so it is not read as a command name. */
  quoted: boolean;
  /** The target of ">" or ">>". */
  redirect: boolean;
  /** Commands run while the word is put together. */
  runs: string[];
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
      word ??= { text: "", quoted: false, redirect, runs: [] };
      if (double !== undefined) word.runs.push(...substitutions(double));
      word.quoted ||= plain === undefined;
      word.text += double?.replace(/\\(["\\])/g, "$1") ?? single ?? plain;
    }
  }
  end();
  return all;
}

const programName = (path: string) => path.split(/[\\/]/).pop()!.toLowerCase().replace(/\.exe$/, "");

export function readsSecretFile(script: string, depth = 0): boolean {
  return commands(script).some((words) => {
    const shell = words.length > 0 && SHELLS.has(programName(words[0]!.text));
    let reading = false;
    return words.some((word, index) => {
      if ((word.redirect || reading) && SECRET_FILE.test(word.text)) return true;
      if (depth < 3 && word.runs.some((run) => readsSecretFile(run, depth + 1))) return true;
      // The script handed to another shell is a command of its own, however it is quoted.
      if (shell && depth < 3 && index > 0 && SCRIPT_FLAG.test(words[index - 1]!.text) && word.quoted) return readsSecretFile(word.text, depth + 1);
      reading ||= !word.quoted && READERS.has(programName(word.text));
      return false;
    });
  });
}
