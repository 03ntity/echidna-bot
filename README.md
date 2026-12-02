<div align="center">

# echidna-bot

<img src="assets/echidna-logo.png" alt="echidna-bot logo: a pixel-art girl with long white hair and a butterfly clip peeking over the word ECHIDNA, chat companion + group admin" width="240">

### A WhatsApp friend that texts like a real person, and helps run your groups.

**Bring any OpenAI-compatible model. Give it your own persona. It remembers people by itself.**

[![Node.js 22.13+](https://img.shields.io/badge/node-%E2%89%A522.13-3c873a?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178c6?style=flat-square&logo=typescript&logoColor=white)](tsconfig.json)
[![zapo-js](https://img.shields.io/badge/WhatsApp-zapo--js-25d366?style=flat-square)](https://zapo.to)
[![OpenAI-compatible](https://img.shields.io/badge/LLM-OpenAI--compatible-412991?style=flat-square)](#connect-your-model)
[![SQLite + sqlite-vec](https://img.shields.io/badge/memory-SQLite%20%2B%20sqlite--vec-003b57?style=flat-square&logo=sqlite&logoColor=white)](#how-echidna-works)
[![Custom personas](https://img.shields.io/badge/persona-customizable-ff8fab?style=flat-square)](persona/README.md)
[![GitHub stars](https://img.shields.io/github/stars/03ntity/echidna-bot?style=flat-square&logo=github)](https://github.com/03ntity/echidna-bot/stargazers)
[![MIT license](https://img.shields.io/badge/license-MIT-f4c430?style=flat-square)](LICENSE)

**[Make your own persona](persona/README.md) · [Configuration](.env.example) · [Commands](#commands)**

[Quick start](#quick-start) · [See it in chat](#see-it-in-chat) · [How echidna works](#how-echidna-works) · [What it can do](#what-it-can-do) · [Your own persona](#make-it-yours) · [FAQ](#faq) · [Documentation](#documentation)

<code>npm install && npm start</code>

</div>

> [!IMPORTANT]
> echidna-bot uses [zapo-js](https://zapo.to), an **unofficial** WhatsApp Web client. It is not
> affiliated with WhatsApp or Meta. Run it on a **dedicated number**: WhatsApp may restrict
> accounts that behave like bots.

<div align="center">

<br />

<table aria-label="What echidna-bot is">
<tr>
<td align="center" width="360">
  <h3>💬 A friend to talk to</h3>
  Short bubbles, typing indicator, mood emoji and reactions,<br/>
  a romantic mode for the partner, and long-term memory.<br/>
  <sub>Private chats · Mentions · Replies</sub>
</td>
<td align="center" width="360">
  <h3>🛡️ A member who helps run the group</h3>
  Reminders, notes, moderation, welcome messages<br/>
  and a searchable archive of everything shared.<br/>
  <sub>Admins · Archive · Recaps</sub>
</td>
</tr>
</table>

<br />

</div>

---

Add echidna-bot to a group and it behaves like one more member. It jokes back, remembers that you have an exam on Friday, and reminds you the night before. It finds the form link someone shared last week, and kicks spammers when an admin asks.

It is not a support bot. The persona types like a real person, guided by a style guide and by example exchanges, which can be built from your own chats. It stays quiet when a message needs no answer, and it reacts with an emoji when a reaction says enough.

Everything runs on your machine. Messages and memories stay in a local SQLite database. Only the messages the bot reads are sent to the model provider you configure.

## Quick start

### Run the bot

You need [Node.js 22.13+](https://nodejs.org) and a WhatsApp number for the bot.

```bash
git clone https://github.com/03ntity/echidna-bot.git
cd echidna-bot
npm install
cp .env.example .env
```

Fill in the model settings (see below) and `BOT_OWNERS` (your number, digits only). Then start the bot:

```bash
npm start
```

Scan the QR code in **WhatsApp → Linked devices**. To pair with an 8-character code instead, set `WA_PAIR_PHONE`.

Say hi in a private chat, or mention the bot in a group. Type `/help` for the command list.

### Connect your model

Any OpenAI-compatible Chat Completions endpoint works:

| Provider | `LLM_BASE_URL` |
|---|---|
| OpenAI | `https://api.openai.com/v1` |
| OpenRouter | `https://openrouter.ai/api/v1` |
| Groq | `https://api.groq.com/openai/v1` |
| DeepSeek | `https://api.deepseek.com/v1` |
| Gemini | `https://generativelanguage.googleapis.com/v1beta/openai` |
| Ollama / LM Studio / vLLM | `http://localhost:11434/v1` (or your server) |

```ini
LLM_BASE_URL=https://openrouter.ai/api/v1
LLM_API_KEY=sk-...
LLM_MODEL=your-model-id
```

- **Seeing images and videos** needs a model with image input.
- **Reminders, notes and moderation** need tool calling.
- Run `npx tsx scripts/probe-llm.ts` to see what your endpoint supports.

**Optional extras**

| Feature | Setting |
|---|---|
| Semantic memory and archive search | `EMBED_MODEL` (+ `EMBED_BASE_URL`, `EMBED_API_KEY`) |
| Voice-note transcription | `STT_MODEL` |
| Voice replies | `TTS_REPLY_MODE`, `TTS_MODEL` or `TTS_PROVIDER=edge` |
| Social media downloads | [yt-dlp](https://github.com/yt-dlp/yt-dlp) on `PATH` |
| Web search tool | `TAVILY_API_KEY` |

Features whose model or tool is missing turn themselves off.

### Update

```bash
git pull
npm install
npm start
```

The WhatsApp session, archive and memories live in `data/` and survive updates. You don't need to pair again.

## See it in chat

<table>
<tbody>
<tr>
<td>
<h3>Banter, with a mood</h3>
<p>

```text
Budi:  @echi aku lolos interview!!
echi:  SERIUS
echi:  selamat yaa 🥹
Budi:  makasih yaa
       (echi reacts ❤️)
```

</p>
Short bubbles, lowercase, emoji that match the feeling. A "makasih" gets a ❤️ reaction instead of a reply.<br/>
<sub>All examples use the fictional example persona that ships in <code>persona/</code>.</sub>
</td>
</tr>
<tr>
<td>
<h3>It looks at what you reply to</h3>
<p>

```text
Andi:  [photo] bakso pak kumis buka cabang baru
You:   (replying to Andi's photo) @echi itu apaan
echi:  poster promo bakso pak kumis
echi:  15rb doang, gas 😋
```

</p>
Images, stickers, video (frames plus audio), voice notes, PDFs and links are all understood, including the message you reply to.
</td>
</tr>
<tr>
<td>
<h3>It remembers, and finds things</h3>
<p>

```text
Rina:  @echi link form lomba kemarin mana
echi:  ini
echi:  forms.gle/… deadline jumat 23:59
```

</p>
Links, files and announcements are archived silently and found by meaning. Facts about people are learned automatically and kept private to the chat they came from.
</td>
</tr>
</tbody>
</table>

## How echidna works

```mermaid
flowchart LR
    WA([WhatsApp]) <--> Z[zapo-js client]
    Z --> R{router}
    R -->|blockword| MOD[moderation]
    R -->|/command| CMD[commands]
    R -->|DM or addressed| CHAT[responder]
    R -->|looks important| CAP[archive capture]
    CHAT <--> LLM[[your LLM<br/>tool-calling loop]]
    LLM <--> TOOLS[tools: reminders · notes · archive · moderation · media]
    CHAT --> SEND[human-like sender<br/>typing · bubbles · reactions]
    CAP --> DB[(SQLite · FTS5 · sqlite-vec)]
    CHAT <--> MEM[memory recall]
    MEM --> DB
    WORK[[background]] --> EXT[fact extraction] --> DB
    WORK --> SCHED[reminders · recaps · dead links]
```

For every reply, echidna does the following:

1. **Finds out who is talking.** It resolves the sender to one person, whether WhatsApp shows a phone number or a LID, and picks their persona mode (friend or partner).
2. **Gathers context:**
   - the recent chat;
   - the quoted message and its media;
   - what it remembers about the sender and the people they mention;
   - archive hits, when someone asks about the archive;
   - the 5 most similar style examples from the persona.
3. **Asks your model** to answer, calling tools when needed.
4. **Sends the reply like a person.** It waits a short reading delay, shows a typing time that matches the length, sends one bubble per line, and adds a reaction when the model asks for one.

Meanwhile, a background worker turns each person's new messages into durable facts. Examples are nicknames, plans, birthdays and likes. Secrets such as passwords and OTPs are never stored.

<details>
<summary><strong>Project layout</strong></summary>

| Path | Role |
|---|---|
| `src/index.ts` | Event wiring, router, schedulers |
| `src/ai/` | OpenAI-compatible client and tool loop, persona prompt, tools, embeddings |
| `src/chat/responder.ts` | Companion replies: history, media, memory, queues |
| `src/memory/` | Fact extraction, hybrid recall, vector indexes, archive search |
| `src/features/` | Reminders, notes, warnings, moderation, settings, time helpers |
| `src/media/` | Stickers, downloads, text-to-speech, ffmpeg helpers |
| `src/analyze/` | SSRF-safe fetching; page, PDF, image and video reading; speech-to-text |
| `src/capture/`, `src/digest.ts` | Archive capture, recaps, scheduled jobs |
| `src/wa/` | zapo client, identities, group metadata, human-like sender |
| `persona/` | The fictional example persona and the guide to making your own (`persona/private/` is git-ignored) |
| `scripts/` | Persona builder, smoke tests, live probes |

</details>

## What it can do

| Area | Highlights |
|---|---|
| **Chat** | Persona voice, mood emoji and reactions, `[NO_REPLY]` silence, a romantic mode per person, and rules for heavy feelings. Answers a burst of messages once. Has a prompt-leak guard and rate limits |
| **Memory** | Learns facts on its own. Recall combines semantic, keyword, important and upcoming-date facts. Private facts stay private. Asking "lupain itu" makes it forget |
| **Media understanding** | Images, animated stickers, video frames with a transcript, voice notes, PDFs, web pages and social videos |
| **Media tools** | Stickers with meme text, sticker to image, pack and author retagging, downloads from TikTok, IG, YT, X and FB, and voice-note replies |
| **Group admin** | Kick and warn with auto-kick, a blockword and link filter (edits included), welcome and goodbye, admin-only access, and a leaderboard |
| **Archive** | Silent capture of links, files and announcements, search by meaning, recaps, deadline reminders, a dead-link sweep, and opt-out |
| **Personal tools** | Reminders (one-off, daily, weekly, monthly), personal and group notes, and web search |

## Make it yours

[`persona/`](persona/) holds a **fictional example persona**, written by hand and not taken from anyone's chats. Make your own in `persona/private/`. That folder is git-ignored, so your persona and your chats never reach the repository:

```bash
# 1. Start from the example style guide
mkdir -p persona/private && cp persona/persona.md persona/private/

# 2. Build a few-shot bank from a WhatsApp export (More → Export chat → Without media)
npx tsx scripts/build-persona.ts --chat _chat.txt --me "Their Name" --censor "Friend1,Hometown" --out persona/private

# 3. Point the bot at it
echo "PERSONA_DIR=./persona/private" >> .env
echo "BOT_NAME=mybot" >> .env
```

- The builder removes system notices, media placeholders, links, phone numbers, emails and censored names. It also tags romantic exchanges and prints style numbers for your guide.
- `persona/private/`, every `examples.jsonl` and `style-stats.json`, and raw chat exports are all **git-ignored**.
- Without your own bank, the bot uses the public `examples.sample.jsonl`.

Full guide: **[persona/README.md](persona/README.md)**.

## Commands

The default prefixes are `/`, `.` and `!`; owners can change them with `/prefix`. Almost everything also works in plain language, for example "ingetin aku besok jam 7 bawa laptop". Every command name and alias from [kurisu](https://github.com/meowdiocre/kurisu) works too (`summary`, `reminder`, `gmode`, `smeme`, `colong`, `tovid`, `>`, `$` and so on), plus common names such as `tosticker`, `toaudio` and `h`.

<details>
<summary><strong>Everyone</strong></summary>

| Command | What it does |
|---|---|
| `/help` (`/menu`) | Shows the command list |
| `/ping` | Latency, uptime, CPU, RAM, OS and Node version |
| `/ingat <kapan> \| <apa>` · `/ingat` · `/ingat batal\|jeda\|lanjut <id>` | Reminders: `10m`, `20:30`, `2026-12-24 08:00`, `daily 08:00`, `weekly senin 07:00`, `monthly 1 09:00`. They can be paused and resumed |
| `/note [list\|add\|get\|del] [nama] [isi]` | Personal notes |
| `/analisis [fokus]` | Analyzes the quoted or attached image, video, file or link |
| `/s` (`/tosticker`) `[atas\|bawah]` · `/toimg` · `/take <pack>\|<author>` | Stickers from images, videos, GIFs or links, with optional meme text; sticker back to image or video; new pack/author |
| `/tomp3` · `/tovn` · `/togif` | Reply to audio or video: turn it into an MP3, a voice note, or a silent looping video |
| `/dl <link> [mp3]` | Downloads from social media |
| `/vn <teks>` | Says the text as a voice note |
| `/del` | Reply to one of the bot's messages to delete it |
| `/persona` | Shows your persona mode |

</details>

<details>
<summary><strong>Groups</strong></summary>

| Command | Who | What it does |
|---|---|---|
| `/cari` · `/link` · `/file` · `/penting` · `/siapa <topik>` | all | Searches the archive |
| `/rekap [3 hari\|100]` · `/lewat` | all | Recap of a period or of the last N messages, or of what you missed |
| `/gnote [nama] [isi]` | all | Group notes; only admins can write them |
| `/board` | all | The 10 most active members |
| `/member [@orang]` | all | A member's score, warnings, role and last activity |
| `/optout` · `/optin` | all | Stops or resumes archiving your messages |
| `/member set <score\|warnings\|name> <nilai>` | admin | Corrects a member's data; `+5` or `-2` changes it relatively |
| `/kick` · `/warn [alasan]` · `/unwarn` | admin | Acts on the member you reply to, mention or type the number of |
| `/promote` · `/demote` | admin | Makes a member admin, or removes their admin role |
| `/hidetag <teks>` · `/tagall [teks]` | admin | Mentions every member, silently or as a visible list |
| `/group open\|close\|lock\|unlock` · `/buka` · `/tutup` | admin | Who may send messages, and who may edit the group info |
| `/linkgc` · `/revoke` | all · admin | Shows the invite link; resets it |
| `/setname <nama>` · `/setdesc <teks>` | admin | Renames the group or changes its description |
| `/del` | admin | Reply to anyone's message to delete it |
| `/randkick <skor\|min-max> [jumlah]` | admin | Kicks random inactive members in a score range. Admins, owners, the bot and you are never picked |
| `/welcome on\|off [teks]` · `/goodbye on\|off [teks]` | admin | Templates; use `{user}` and `{group}` |
| `/blockword add\|del\|list <kata\|link:all\|link:wa>` | admin | Message filter |
| `/akses all\|admin` (`/gmode`) · `/maxwarn <n>` · `/arsip on\|off` | admin | Group settings |
| `/aturan [isi]` · `/hapus <id>` | admin | What to archive and when to send recaps; delete an archive item |

</details>

<details>
<summary><strong>Owner</strong></summary>

| Command | What it does |
|---|---|
| `/persona @user pacar\|teman` · `/persona pacar` | Sets someone's persona mode, or your own |
| `/owner list\|add\|del` | More owners besides `BOT_OWNERS`, added by reply, mention or number |
| `/mode public\|self` | `self` makes the bot answer owners only |
| `/prefix list\|add\|set\|del\|reset` | Command prefixes (1–3 symbols each) |
| `/shortcut list\|add\|del\|reset` | Makes a sticker, or a reaction emoji, run a command. For example, reacting 🖼️ to a sticker runs `toimg` on it |
| `/join <link>` · `/leave` | Joins a group by invite link, or leaves the current group |
| `/eval <js>` · `/exec <shell>` | Runs code on the host. **Off by default**; enable with `OWNER_EVAL=true` only if you understand the risk |

</details>

## FAQ

<details>
<summary><strong>Which models work?</strong></summary>

Any model behind an OpenAI-compatible `/chat/completions` endpoint. Small fast models are fine for chatting.
- Vision features need image input.
- Reminders, notes and moderation need tool calling.
- Set `LLM_VISION=false` or `LLM_TOOLS=false` when your model lacks them.
- Structured output falls back from `json_schema` to `json_object` to a prompt-only mode by itself.

</details>

<details>
<summary><strong>Is my data sent anywhere?</strong></summary>

Messages, the archive and the memories are stored locally in `data/`. Only the messages the bot reads go to the model, embedding, STT or TTS providers you configure.

The bot introduces itself when it joins a group. Members can `/optout`, which also wipes what it learned about them there. People can also ask it to forget them.

</details>

<details>
<summary><strong>Why doesn't it reply?</strong></summary>

- **In groups,** it only answers when you mention it, reply to it or say its name.
- **After downtime,** messages older than 5 minutes are stored but never answered.
- **Otherwise,** check the `LLM answered` and `Reply sent` lines in the log.

</details>

<details>
<summary><strong>What is romantic mode?</strong></summary>

It is a per-person mode for the bot's partner: pet names, care and warmer emoji. In groups it stays lighter, because everyone is reading.

To turn it on, an owner runs `/persona @user pacar`, or `/persona pacar` for themselves. You can also list numbers in `PERSONA_PARTNERS`. Everyone else gets friend mode.

</details>

<details>
<summary><strong>What are the "missing sender key" warnings?</strong></summary>

They are normal for a newly linked device. Group encryption keys arrive as members send new messages, so the warnings fade on their own.

</details>

<details>
<summary><strong>The process exited with "Fatal WhatsApp disconnect"</strong></summary>

The session was replaced, unlinked or banned, so reconnecting cannot help. Delete `data/wa-state.sqlite` and pair again. If the number was banned, use a different one.

</details>

## Documentation

| Topic | Where |
|---|---|
| Every setting, with comments | [`.env.example`](.env.example) |
| Making a persona and the dataset format | [`persona/README.md`](persona/README.md) |
| The example persona's style guide | [`persona/persona.md`](persona/persona.md) |
| Development checks | `npm run typecheck`, `npx tsx scripts/smoke.ts` (offline, fake LLM), `npx tsx scripts/smoke.ts --llm` |
| Live probes | `scripts/probe-llm.ts`, `try-persona.ts`, `try-semantic.ts`, `try-image.ts` |

## License

[MIT](LICENSE). The license covers the code and the example persona. Personas you build from real chats are yours, and should stay private.

## Acknowledgements

- [zapo-js](https://zapo.to) — the WhatsApp Web client.
- [kurisu](https://github.com/meowdiocre/kurisu) — inspiration for the companion and admin feature set.
- [sqlite-vec](https://github.com/asg017/sqlite-vec), [better-sqlite3](https://github.com/WiseLibs/better-sqlite3), [sharp](https://sharp.pixelplumbing.com), [yt-dlp](https://github.com/yt-dlp/yt-dlp), [unpdf](https://github.com/unjs/unpdf).
