# Canon sync

Keeps the AnythingLLM workspace **The Librarian** in step with the canon published on the Drupal site.

It reads `/izizop/songs`, `/izizop/fragments`, `/izizop/albums`, `/izizop/collections` and `/izizop/headings`, turns every song, annotation, text fragment, album (IZIZOP vessel, with its description, tracklist and Bandcamp text), collection (description and contents grouped by heading), heading (tag) and library section into its own document with a citation header (title, type, song/vessel or collection, source URL), and adds a `Placement` line (e.g. `The Nazilic Concordance › Glossa Nazilicum`) to each fragment's header. It then:

- uploads and embeds new or changed items,
- removes items that were deleted, unpublished or trashed on the site,
- leaves unchanged items alone, so refreshes are quick,
- keeps every earlier version in a local SQLite file (`canon_sync.sqlite`), so canon changes are on record.

Documents are stored in the AnythingLLM documents folder `bibliotheca-canon`.

## Setup (once)

1. In AnythingLLM: **Settings → Developer API → Generate New API Key**.
2. Copy `.env.example` to `.env` in this folder and paste the key into `ANYTHINGLLM_API_KEY`.
3. Check `ANYTHINGLLM_WORKSPACE` matches the workspace slug (the last part of the workspace's URL).

AnythingLLM must be running. Only the Python standard library is needed.

## Use

```bash
python3 canon_sync.py --dry-run   # preview what would change
python3 canon_sync.py             # refresh the workspace
python3 canon_sync.py status      # what is synced
python3 canon_sync.py changes     # recent canon changes
python3 canon_sync.py --rebuild   # remove everything synced and re-add it
```

## Writing archive (`source/`)

Your own writing moves through folders in `source/` and enters the workspace once it reaches `canon/`:

```
source/
├── drafts/    raw writing
├── pending/   approved, awaiting entry
├── canon/     final: synced into AnythingLLM as "manuscript" documents
└── ledger/    ingest.log — what was ingested, cleared or retracted, and when
```

- Write in Markdown (`.md`), so the folder can be edited in Obsidian or any Markdown editor. Older `.txt` files still work. Only files directly inside these folders count; files left loose in `source/` are ignored.
- The title comes from a first line `# Heading` (or `Title: …`) if there is one; otherwise from the file name (`oculus-draconis.md` → "Oculus Draconis").
- Keep the same file name from draft to canon. That is how gc knows which drafts are earlier versions.

```bash
python3 canon_sync.py                  # ingests files in source/canon along with the site
python3 canon_sync.py gc --dry-run     # preview what gc would clear
python3 canon_sync.py gc               # clear ingested files out of source/
python3 canon_sync.py retract X.md     # take an ingested manuscript out of the workspace
```

`gc` deletes each file in `canon/` that has been ingested and not edited since, plus any file in `drafts/` or `pending/` with the same name (any extension). Files that are new or edited since ingest are kept until the next sync. The text stays in AnythingLLM and in `canon_sync.sqlite`.

Clearing a file does not remove it from the workspace, and `--rebuild` re-adds it from the stored text. To change a manuscript later, put a file with the same name in `canon/` and sync, which replaces it. To remove one, use `retract`. A renamed file counts as a new manuscript, so retract the old name.

## Editing the annotations

`annotations.py` helps edit the scholarly annotations in batches: it scores them for the sentence patterns that read as LLM writing, exports them as Markdown, drafts rewrites in the Marginalia voice, and writes the ones you approve to a CSV. It never changes the site.

```bash
python3 annotations.py score                    # score every annotation, worst songs first
python3 annotations.py export "Song title"      # one file per song in source/drafts (--all for every song)
python3 annotations.py rewrite song-title       # draft rewrites for annotations with 2 or more tells
python3 annotations.py rewrite song-title 3 7   # only these; --redo replaces unapproved rewrites
python3 annotations.py csv                      # approved changes to source/ledger/annotations.csv
```

- Each annotation is a section. The rewrite is the live text and the original sits below it in a folded callout. Edit the text, then tick **Approved**. To reject a rewrite, copy the original back.
- Leave the `%% annotation … %%` line alone: it ties the text to its page.
- Only ticked annotations that differ from the site reach the CSV. Any that were edited on the site after the export are left out and listed.
- `check:` lines point at things to look at, such as a missing name or a changed quotation. They catch slips, not changes of meaning, so read each rewrite against its original.
- Rewrites run in the AnythingLLM workspace `the-editor` (set `ANNOTATION_WORKSPACE` in `.env` to change it) with `prompts/annotation-rewrite-prompt.txt`, which you can edit freely.
- `/read song-title.md [3]` reviews one annotation as usual.
- **Don't `/promote` or `/publish` these files.** Publishing would add them to the workspace as manuscripts, next to the annotations already synced from the site.

**Importing.** The site's "Annotation updates" feed type takes the CSV. It matches on UUID, changes only the annotation text, never creates or deletes anything, and saves each update as a new revision.

1. Try it locally first: go to `/feed/add/annotation_updates`, upload `source/ledger/annotations.csv`, and choose **Save and import**. The message should give the number of approved annotations.
2. Check a few annotations, then back up the production database and do the same there.
3. Run `python3 canon_sync.py` so the Librarian has the new text.
4. Move the finished song file out of `source/drafts`.

To undo an update, revert the annotation on its **Revisions** tab.

## Driving the archive from AnythingLLM

`anythingllm-skill/canon-archive/` is a custom agent skill that lets the Librarian work the archive for you. It can create drafts, revise them, promote files from drafts to pending, publish them from pending into canon (publishing runs `canon_sync.py`), open a file in Obsidian, list each stage, read a file, and recall any published canon entry by title. Every action is added to `source/ledger/ingest.log`, next to the script's own ingested and cleared entries.

**Install (once).** Link the skill into AnythingLLM Desktop's storage, then restart AnythingLLM:

```bash
ln -s "$PWD/anythingllm-skill/canon-archive" "$HOME/Library/Application Support/anythingllm-desktop/storage/plugins/agent-skills/canon-archive"
```

Then open **Settings → Agent Skills**, switch on **Canon archive**, and check its settings: the folder holding `canon_sync.py`, the full path to `python3`, and the Obsidian vault name for `source/` (default `source`; leave it empty to let Obsidian choose the vault by path). Because it's a link, edits to the skill here take effect after an AnythingLLM restart.

**Aliases.** Type `/` in the chat box (or click the slash-command button) and add a new preset. Each preset's text replaces the command before AnythingLLM checks for `@agent`, so a preset that starts with `@agent` opens agent mode for you:

| Command | Prompt |
| --- | --- |
| `/draft` | `@agent Call the Canon archive tool with action draft now. If I paste text below, pass it word for word (its first line is the title). If I only give a title or refer to earlier text, pass just the title and set use_last_reply to true. Draft:` |
| `/revise` | `@agent Call the Canon archive tool with action revise now. Pass my file name and any [section] in square brackets exactly as I typed them. If I paste text below, pass it word for word; otherwise set use_last_reply to true. File:` |
| `/edit` | `@agent Use the Canon archive skill with action edit to open this file in Obsidian:` |
| `/read` | `@agent Call the Canon archive tool with action read now. Pass my file name and any [section] in square brackets exactly as I typed them, then follow the tool's instructions. File:` |
| `/recall` | `@agent Call the Canon archive tool with action recall, passing this title or document name exactly as I wrote it (a type word alone lists that type's titles), then do what I ask with the full text:` |
| `/promote` | `@agent Use the Canon archive skill with action promote (drafts to pending) on this file:` |
| `/publish` | `@agent Use the Canon archive skill with action publish (pending into canon, then sync) on this file:` |
| `/retract` | `@agent Use the Canon archive skill with action retract to take this published manuscript out of the workspace:` |
| `/audit` | `@agent Use the Canon archive skill with action list and show me what is in drafts, pending and canon.` |

`/edit the-oculus-draconis` opens that file in Obsidian, at whichever stage it's in, and changes nothing. For example, `/promote the-oculus-draconis.md` moves that draft to pending, and `/publish the-oculus-draconis.md` then moves it into canon and syncs it. Promote only goes from drafts to pending and publish only from pending to canon, and a file moves at most one stage per message. `/retract the-oculus-draconis.md` runs `canon_sync.py retract` with the same checks (the extension can be left off), so run `gc` first if the file is still in canon.

**Recalling canon.** `/recall` fetches the full text of anything in the workspace (songs, annotations, fragments, albums, collections, headings, library sections and your manuscripts) from `canon_sync.sqlite`, which holds one entry for each document in AnythingLLM's `bibliotheca-canon` folder. Unlike ordinary chat, it doesn't depend on search ranking, so the model gets the whole entry:

- `/recall a meeting with micaloz` matches by title; capitals and punctuation don't matter, and a few words of the title are enough if only one entry has them.
- `/recall raw-a-meeting-with-micaloz-798634e6-….json` takes a document name copied from Upload Documents.
- `/recall song The Crystal Caves` puts the type first when a song and a fragment share a title. If a name matches several entries, the reply lists them with their types.
- `/recall songs` (or `fragments`, `collections`, …) lists every title of that type.
- Add a request after it: `/recall song The Crystal Caves — how does it treat the caves compared with the fragment?`

**Tips for local models**

- **Start a new thread for each piece you work on** (+ New Thread in the workspace sidebar). The model's context is 32K tokens, and a few long editorial passes in the history fill it. When that happens, AnythingLLM compresses the prompt and the model skips tool calls, invents results or times out. A fresh thread gives the file and the edit the whole window, and `/revise` still finds the previous reply within that thread.

- To save something the Librarian just wrote, give only a title: `/draft to-bend-the-law.md and include the editorializing`. The skill reads the previous reply from AnythingLLM's chat history itself (`use_last_reply`), so the model never has to copy long text into the tool call, which is where local models fail. The draft includes the reply's opening and closing remarks; trim them in Obsidian. It skips archive commands and their replies, and stays in the current thread.
- Text you paste after `/draft` is saved as given.
- **Use The Editor workspace for editing.** It runs the same model at temperature 0.4 with the strict prompt in `prompts/editor-system-prompt.txt` (remarks only, each as a `> [!editor]` callout block after the paragraph it concerns; no persona, lists or sign-off) and 4 messages of history, so passes over the same text come back in the same shape. The Librarian stays at 0.9 for research and comparison, where variety helps. Temperature is the randomness in word choice: the same text gives different remarks each pass unless it is near 0. (Qwen thinking models loop near 0, so it stays low but not at 0.) The Editor has no canon documents embedded; use the Librarian for lore checks.
- **House style.** Each review also sends `source/House Style.md` (in the Obsidian vault, so you can edit it there), a style sheet drawn from the author's own essays: American spelling with "theatre", serial comma, closed em dashes, numbers and dates, capitalization of lore terms, foreign terms in roman, and voice. Text that follows it is never remarked on; text that breaks it is. Anything it doesn't cover falls back to the Chicago Manual of Style. If the file is missing, reviews run without it. Changes take effect on the next review, with no restart.
- **Severity and verdict.** Each remark is tagged `[fix]` (an error), `[consider]` (a judgement call), `[polish]` (taste; only when there is little else, at most two) or `[praise]` (at most one), and the review ends with a verdict, `ready`, `nearly ready` or `needs work`, written as a last callout at the end of the section. A clean section gets only `ready` and no remarks, so re-running a finished section says so instead of inventing changes. The chat confirms with the tally, e.g. "Added 3 editor remarks (1 fix, 2 consider) to section 1 …; verdict: nearly ready". In the file they are `> [!editor|fix] Fix` callouts; the CSS snippet `source/.obsidian/snippets/editor-remarks.css` colours them for a dark theme: fix soft red, consider gold, polish slate grey, praise mint, verdict sky blue (Settings → Appearance → CSS snippets; callouts show in Live Preview and Reading view, not Source mode). Paragraphs are never split by a remark, so deleting the callouts leaves your original text; search the vault for `[!editor` to find them all.
- When saving a section, anything after a `***` or `---` line in the reply (notes lists, sign-offs) is left out of the file, unless the section itself contains such a line.
- **Quick section editing:** `/read the-art-of-transmission.md [1]` with nothing else after it reviews section 1 and writes the remarks straight into the file; the chat only confirms. The skill sends the section directly to LM Studio (the workspace's chat model, temperature 0.4, prompt `prompts/editor-remarks-prompt.txt`), so it doesn't depend on the agent making a second tool call. The model returns `"exact words" => remark` lines; the skill puts each, as a `> [!editor]` callout, after the paragraph containing those words, and saves. Obsidian shows it at once. Running it again on the same section replaces the earlier remarks. LM Studio's address and token come from AnythingLLM's own settings. Brackets take a number, numeral or heading words (`[IV]`, `[Bhavai]`); file names can be shortened when only one file matches. Add your own request after the brackets (`[2] summarise it`) to get a normal reply instead. The `annotate` action and `/revise` with callouts in the reply place remarks the same way.
- **Long files go one section at a time.** A whole 7,000-word essay plus a marked-up copy of it overflows the 32K context, and the model then invents text it cannot see. `read` refuses files over about 4,500 words and lists their sections instead. Name a section by numeral, number or heading words: `/read the-art-of-transmission.md section IV and provide inline editorial remarks`, then `/revise the-art-of-transmission.md section IV` with nothing after it saves the reply over that section only; the rest of the file is left byte for byte. Sections are the file's main headings (the shallowest heading level used more than once, e.g. `### I. …`). If you leave the section off `/revise` right after `/read … section II`, it still goes to section II (the skill remembers the section last read). A whole-file revise that would leave fewer than half of a file's section headings and under 60% of its words is refused, so one section's reply can't replace a whole essay. When saving a section, anything before the section's heading in the reply (the Librarian's greeting) and a short sign-off after a final `***` or `---` are dropped.
- **Every revise keeps a backup.** The previous version is saved to `source/ledger/backups/<name>.<time>.md` before the file is changed; copy it back to undo.
- To editorialize a file you wrote yourself (in Obsidian, or dropped into `drafts/`): `/read my-story.md editorialize it in place with inline remarks`, check the reply, then `/revise my-story.md` with nothing after it to save that reply over the file. `/revise` uses the latest reply that isn't a status message from `/draft`, `/revise`, `/edit`, `/promote`, `/publish`, `/retract` or `/audit`, so asking those in between is fine, but any other chat in between becomes the "previous reply".
- Local models sometimes claim a tool ran when it didn't. A real call always names the file and its length ("Saved new draft drafts/x.md (8973 characters…)"); if the reply doesn't, nothing happened. Check with `/audit`.
- `gc` stays manual: run `python3 canon_sync.py gc` after promoting things into canon.

Use `--rebuild` after changing the embedding model or chunk settings in AnythingLLM.

To read from the local DDEV site instead of production, set `DRUPAL_BASE_URL=https://drupalmtd.ddev.site` in `.env`.
