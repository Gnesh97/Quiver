import { isUtf8 } from "node:buffer";

/** Finds text in a skill that the person who approves it could not see. */

/**
 * Characters that show nothing or reorder what is shown, other than those that make up an emoji: control characters
 * but tab and line endings, line and paragraph separators, annotation marks, and what Unicode says to ignore.
 */
const HIDDEN = new RegExp(
  "(?!(?<=\\p{Emoji})[\\ufe0e\\ufe0f])" +
  "(?!(?<=\\p{Extended_Pictographic}[\\ufe0f\\u{1f3fb}-\\u{1f3ff}]?)\\u200d\\p{Extended_Pictographic})" +
  "[\\p{Default_Ignorable_Code_Point}\\0-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f-\\x9f\\u2028\\u2029\\ufff9-\\ufffb]", "gu");

const codeOf = (char: string) => char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");

/** A name from the package, so that it cannot be read as a part of the message. */
export const quoteName = (name: string): string => JSON.stringify(name).replace(HIDDEN, (char) => `\\u{${codeOf(char)}}`);

/** A sentence about the first character of `text` that cannot be seen, or null. `shown` names where the text is from. */
export function hiddenText(shown: string, text: string): string | null {
  // A mark at the very start only names the encoding.
  const hidden = text.replace(/^\ufeff/, " ").matchAll(HIDDEN).next().value;
  if (!hidden) return null;
  const line = text.slice(0, hidden.index).split("\n").length;
  return `${shown} has a character that cannot be seen: U+${codeOf(hidden[0])} on line ${line}.`;
}

/** The same for a whole package. A file that is not text, such as a picture, can hold any bytes. */
export function hiddenInSkill(description: string, contents: Map<string, Buffer>): string | null {
  for (const [file, content] of contents) {
    const shown = quoteName(file);
    const found = hiddenText(`The file name ${shown}`, file) ??
      (isUtf8(content) ? hiddenText(shown, content.toString("utf8")) : file === "SKILL.md" ? "SKILL.md is not UTF-8 text." : null);
    if (found) return found;
  }
  // YAML escapes can write what the file itself does not show.
  return hiddenText('The description in "SKILL.md"', description);
}
