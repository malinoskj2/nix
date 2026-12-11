import emojiLexicon from "../../vendor/vader/emoji_utf8_lexicon.txt";
import vaderLexicon from "../../vendor/vader/vader_lexicon.txt";
import { ChatScorer } from "./chat.ts";

export const scorer = new ChatScorer(vaderLexicon, emojiLexicon);
