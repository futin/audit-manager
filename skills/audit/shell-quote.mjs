// shell-quote.mjs: the one place a value becomes a word of a shell command, whether the skills run that command or print it for a person to paste.
//
// Library: import { shellQuote, shellWord } from "./shell-quote.mjs"

/** `word` as one POSIX-shell single-quoted word; an embedded quote is closed, escaped and reopened. */
export const shellQuote = (word) => `'${word.replaceAll("'", "'\\''")}'`;

/** `word` as it is when a shell reads every character of it as itself, else `shellQuote(word)`. For commands a person reads. */
export const shellWord = (word) => (/^[\w@%+=:,./-]+$/.test(word) ? word : shellQuote(word));
