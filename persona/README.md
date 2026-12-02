# Personas

A persona is a folder with these files:

| File | What it is | Commit it? |
|---|---|---|
| `persona.md` | The style guide: who the bot is, how it types, emoji, romantic mode, hard rules. The whole file goes into the system prompt. | Only the public example |
| `examples.jsonl` | Few-shot bank of real exchanges in that voice. The bot shows the model the 5 most similar ones for every reply. | **No.** It is real chat data and is git-ignored |
| `examples.sample.jsonl` | A small hand-written bank, used when `examples.jsonl` is missing. | Yes |
| `style-stats.json` | Numbers measured from your chats, written by the builder. | No |

This folder holds a **fictional example persona** ("echi"). It was written by hand and is not taken from anyone's chats. Keep your real persona in **`persona/private/`**. That folder is git-ignored, so your style guide and your chats stay on your machine. Point the bot at it in `.env`:

```ini
PERSONA_DIR=./persona/private
```

## Make your own persona

**1. Write the style guide.** Copy `persona.md` into `persona/private/` and rewrite it:
- the identity;
- the key numbers;
- the vocabulary;
- emoji;
- the tone samples.

Keep these sections, because the code and prompts rely on them:
- *When to stay silent* (`[NO_REPLY]`);
- *Emoji and reactions* (`[REACT:<emoji>]`);
- *Hard rules*.

Set `BOT_NAME` in `.env` to the name your persona answers to.

**2. Build the few-shot bank from real chats** (optional, but it makes the voice much more natural).
1. In WhatsApp, open a chat with the person whose style you want, then choose **More → Export chat → Without media**.
2. Unzip the export.
3. Run:

```bash
npx tsx scripts/build-persona.ts \
  --chat path/to/_chat.txt \
  --me "Their name as shown in the export" \
  --censor "Friend1,Friend2,Nickname,Hometown" \
  --out persona/private
```

- `--chat` can be repeated to combine several exports.
- `--me` can be repeated if the person changed their display name.

What the builder does:
- Keeps each message from `--me` together with the 3 messages before it, from the same conversation within 6 hours.
- Drops system notices, media placeholders, links, phone numbers, emails and @mentions.
- Drops every message that contains a `--censor` word.
- Tags exchanges with pet names as `romantic`. Those are used only in romantic mode. Change the pattern with `--romantic`.
- Writes `examples.jsonl` and `style-stats.json`, then prints the numbers for the *Key numbers* table.

**3. Review, then restart.**
1. Skim `examples.jsonl` and delete any line you would not want a stranger to see. The model copies tone, but it can echo short phrases.
2. Restart the bot.
3. The log line `Persona loaded from …: N style examples` confirms which folder and file were used.

Test the voice without WhatsApp:

```bash
npx tsx scripts/try-persona.ts "budi: @echi halo" "rina: @echi kangen"
```

## Format of `examples.jsonl`

One JSON object per line. `aku` is the persona and `lawan` is the other person:

```json
{"context":[{"who":"lawan","text":"nanti jadi nonton kan"}],"reply":"jadi dong","romantic":false}
```

## Consent

Only build a persona from chats you are allowed to use. Ideally, use your own messages, or get the other person's permission. Never commit a persona built from someone's real chats to a public repository.
