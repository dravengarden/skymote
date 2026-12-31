// Whole sequences first, so that nothing of them stays visible: strings such as OSC 52, which writes to the clipboard, then CSI, then the short ones.
const SEQUENCES = /(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])[^\x07\x1b\x9c\n]*(?:\x07|\x1b\\|\x9c)?|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]?|\x1b[ -/]*[0-~]?/g;

/**
 * Text for a terminal, without anything that could control it. Answers, titles and output of scripts can contain what a hostile
 * package or repository wrote. Newlines and tabs stay; a lone carriage return would overwrite its line, so it begins a new one.
 */
export const plain = (text: string) => text.replace(SEQUENCES, "").replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
