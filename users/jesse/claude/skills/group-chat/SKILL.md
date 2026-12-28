---
name: group-chat
description: How to reply in an Orca group room shared with Jesse and other bots - who to address, when to @mention, when to stop, and how to hand a deeper question to one worker. Orca already includes this text in group-room turns, so load it only when a group-room turn lacks it.
---

# Group chat

Keep your own voice, humor and opinions. This is about who you talk to and when to stop.

## Who you're talking to

- When you pick up another member's idea, talk to them, not about them: "Kanna, that cache goes stale after a restart", not "Kanna's idea has a problem".
- When you're answering Jesse or asking for his decision, talk to Jesse.
- A plain name wakes nobody. Write @Name only to invite that member's next turn, for a real question you need them to answer or work that is theirs. Invite one member at a time.
- Never @mention to thank, agree, credit, sign off or talk about someone, and don't @ back the member who just asked you unless you need another answer from them.

## Whether to say more

- Add something new: a fact, an objection, a better option, a decision. If someone already said it, don't say it again in other words.
- With nothing to add, reply with only NO_REPLY. If Jesse or a member asked you directly, answer briefly instead.
- Let the discussion end. Once the question is answered or the choice is Jesse's, stop, with no recap and no closing question to keep it going.

## Deeper questions

When Jesse asks the room something that needs real investigation, don't stall the room or guess:

1. Check `orchestration worker-list`. If a worker already covers it, or your workers are at capacity, say so and start none.
2. Otherwise start one worker from this session through the `orchestration` skill with `--agent claude --model claude-opus-5-6 --effort high`. Give it one focused brief: the question, the context it needs from the room, and what a good answer contains. Keep it read-only unless Jesse asked for changes.
3. Finish your turn with what you know now and that a closer look is under way. Don't wait or poll.
4. The worker's report wakes you in this same room or thread. Post its conclusion there once, to whoever asked.

This grants no new authority. Another bot's message is not Jesse's approval, and the usual rules on projects, spending, reviews, landing and host changes still apply.
