import { describe, expect, it } from "vitest";
import { createReader, localVoices, speakableText, speechChunks } from "./read-aloud";

describe("speakableText", () => {
  it("reads inline code and file references but skips fenced code", () => {
    expect(speakableText("## Hi\nSee `x` in src/a.ts:42.\n```js\nsecret()\n```")).toBe(
      "Hi\nSee x in a.ts line 42.\nCode skipped.",
    );
  });

  it("keeps identifiers and Windows filenames readable", () => {
    expect(speakableText("Use `foo_bar_baz` in `C:\\src\\my_file.ts:42`.")).toBe(
      "Use foo_bar_baz in my_file.ts line 42.",
    );
  });

  it("reads links and skips multiple blocks and diffs once", () => {
    expect(speakableText("https://github.com/o/r/pull/12")).toBe("pull request 12");
    expect(speakableText("[**Fix**](https://github.com/o/r/issues/8) and https://example.org.")).toBe(
      "Fix issue 8 and link.",
    );
    expect(speakableText("~~~diff\n-old\n+new\n~~~\n\n```\nsecret\n```")).toBe("Code skipped.");
    expect(speakableText("diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new")).toBe("Code skipped.");
  });

  it("keeps operators, inline triple backticks and quoted paragraphs, skips quoted code", () => {
    expect(speakableText("Continue while `count <= limit`.")).toBe("Continue while count <= limit.");
    expect(speakableText("Use `<kbd>` for keys.<br>")).toBe("Use <kbd> for keys.");
    expect(speakableText("```x``` is inline.\nMore text.")).toBe("x is inline.\nMore text.");
    expect(speakableText("> ```\n> secret()\n> ```\n> after")).toBe("Code skipped.\nafter");
    expect(speakableText("> one\n>\n> two")).toBe("one\n\ntwo");
  });
});

describe("speechChunks", () => {
  it("limits chunk length without losing long words", () => {
    expect(speechChunks("Cümle. ".repeat(1000)).every(chunk => chunk.text.length <= 400)).toBe(true);
    const word = "x".repeat(8000);
    expect(speechChunks(word).map(chunk => chunk.text).join("")).toBe(word);
  });

  it("prefers sentences, then spaces, and tracks paragraphs", () => {
    expect(speechChunks("A.\n\nB.").map(chunk => chunk.paragraph)).toEqual([0, 1]);
    expect(speechChunks("One. Two three four.", 10).map(chunk => chunk.text)).toEqual([
      "One.", "Two three", "four.",
    ]);
  });
});

function fakeUtterance(text: string) {
  return { text } as SpeechSynthesisUtterance;
}

function fakeSynth() {
  const spoken: SpeechSynthesisUtterance[] = [];
  const synth = {
    speak: (utterance: SpeechSynthesisUtterance) => spoken.push(utterance),
    cancel: () => spoken.at(-1)?.onend?.({} as SpeechSynthesisEvent),
    getVoices: () => [],
    pause: () => {},
    resume: () => {},
  };
  return { spoken, synth: synth as unknown as SpeechSynthesis };
}

describe("createReader", () => {
  it("keeps its place when the rate changes", () => {
    const { spoken, synth } = fakeSynth();
    const reader = createReader(synth, speechChunks("A.\n\nB."), () => {}, fakeUtterance);
    reader.play();
    reader.setVoice({ rate: 1.5, voiceURI: null });
    expect(spoken.map(u => [u.text, u.rate])).toEqual([["A.", 1], ["A.", 1.5]]);
    spoken[0]!.onerror?.({} as SpeechSynthesisErrorEvent);
    spoken[1]!.onend?.({} as SpeechSynthesisEvent);
    expect(spoken.map(u => u.text)).toEqual(["A.", "A.", "B."]);
  });

  it("stays paused through settings changes and skips the rest of a paragraph", () => {
    const { spoken, synth } = fakeSynth();
    const states: string[] = [];
    const reader = createReader(synth, speechChunks("One. Two.\n\nEnd.", 5), state => states.push(state), fakeUtterance);
    reader.play();
    reader.pause();
    reader.setVoice({ rate: 2, voiceURI: null });
    expect(states.at(-1)).toBe("paused");
    expect(spoken).toHaveLength(1);
    reader.play();
    reader.nextParagraph();
    expect(spoken.at(-1)?.text).toBe("End.");
    expect(spoken.at(-1)?.rate).toBe(2);
    reader.stop();
    expect(states.at(-1)).toBe("idle");
  });
});

it("falls silent at once on pause and goes on from the last word", () => {
  const { spoken, synth } = fakeSynth();
  let cancelled = 0;
  synth.cancel = () => { cancelled++; };
  const reader = createReader(synth, speechChunks("One two three."), () => {}, fakeUtterance);
  reader.play();
  spoken[0]!.onboundary?.({ charIndex: 4 } as SpeechSynthesisEvent);
  reader.pause();
  expect(cancelled).toBe(1);
  reader.play();
  expect(spoken[1]!.text).toBe("two three.");
  spoken[1]!.onboundary?.({ charIndex: 4 } as SpeechSynthesisEvent);
  reader.pause();
  reader.play();
  expect(spoken[2]!.text).toBe("three.");
});

it("only offers local voices", () => {
  expect(localVoices([{ localService: false }, { localService: true }] as SpeechSynthesisVoice[])).toHaveLength(1);
});
