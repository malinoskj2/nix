import { readFileSync } from "node:fs";
import { ChatScorer } from "../src/scoring/chat.ts";
import { Vader, parseEmojiLexicon, parseLexicon } from "../src/scoring/vader.ts";

const vendor = new URL("../vendor/vader/", import.meta.url);
export const vaderLexicon = readFileSync(new URL("vader_lexicon.txt", vendor), "utf8");
export const emojiLexicon = readFileSync(new URL("emoji_utf8_lexicon.txt", vendor), "utf8");

export const vader = new Vader(parseLexicon(vaderLexicon), parseEmojiLexicon(emojiLexicon));
export const chat = new ChatScorer(vaderLexicon, emojiLexicon);
