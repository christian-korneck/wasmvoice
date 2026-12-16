<p align="center"><img src="docs/brand/wasmvoice-mark.svg" width="112" alt="wasmvoice logo: an orange block with a bite out of the top, sound rings and a pulse line that draws w and v"></p>

# wasmvoice

wasmvoice is a free, open-source website that turns books (EPUB, TXT and PDF with text) into audiobooks, and narrates text that you paste. The speech engine runs on your own device as WebAssembly, so your books stay on your device.

Site: https://wasmvoice.com (test site: https://test.wasmvoice.com)

## What it does

- **Audiobooks.** Drop an EPUB, TXT or text PDF file. The site splits it into chapters. A PDF without an outline gets one chapter for every 10 pages. A scanned PDF has no text and gets a message.
- **Choose a voice, then start.** A new book waits until you press Start. The models show side by side as cards (speed on this device, download size, languages, quality, licence), and the chosen model's voices show as chips. A chip plays a short ready clip, and the chosen voice can read the first lines of your own book.
- **Play while it converts.** Each finished chapter plays in the page while the other chapters convert. Books and narrations are kept on a shelf in the browser. A book that a reload interrupted is paused, and you can continue it. An optional switch keeps the screen on during a conversion.
- **M4B download.** A finished book downloads as one M4B file with chapter marks, title, author and cover.
- **Text narration.** Paste text and get one audio file, as M4A or WAV. You choose the model and the voice in the same cards and chips. The site offers only the models that support the language of the text.
- **Programming books.** In a book that the site recognises as a programming book, code listings and inline code are read in words, line by line, with symbols as words. Tables are read row by row, with the header of each cell. Code is read in words for English only. In any other book, code is read as plain text.
- **Your own voice, by description.** The OmniVoice model can speak with a voice that you describe in words. The site makes no voice from a recording or a file.

## Privacy

Your texts, books, voices, settings and the result of the device test stay in your browser's storage on your device. The site has no accounts, no analytics and no tracking, and it sends no error reports. It does not use the microphone.

Two things reach other hosts:

- The pages and engine files of the site come from Cloudflare, which sees your device's address, as any web host does. Cloudflare also adds a header that asks your browser to send network error reports to Cloudflare.
- Voice model files are downloaded from Hugging Face when you select a model. The site does not host the models.

Nothing else leaves your device. The full text is in [site/privacy.html](site/privacy.html) (`/privacy.html` on the site).

## Browser support

The site checks for these features, and shows which ones are missing:

- WebGPU, with the `shader-f16` feature
- JavaScript Promise Integration (JSPI)
- cross-origin isolation (needed for threads)
- the origin private file system, with writable files

It does not check the name of a browser or of an operating system. The page for an unsupported browser says that the site works in Google Chrome and Microsoft Edge on a computer, and in Chrome on many Android phones.

A phone is offered only the models whose files are 500 MiB or smaller. A device test on the first visit (about two seconds of matrix work on the GPU, with no download) gives the site a score. The site uses it to estimate the speed of each model and to recommend one.

## Voice models

The site downloads a model only when you select it. Sizes are in decimal units.

| Model | Licence | Download size | Languages | Voices |
| --- | --- | --- | --- | --- |
| Supertonic 3 | OpenRAIL-M | 313 MB | 31 | 10 |
| Kokoro | Apache-2.0 | 208 MB (190 MB model, 18 MB pronunciation data) | 7 | 49 |
| PocketTTS | CC-BY-4.0 | 128 MB for each language | 7, one file for each | 26 in English, 27 in French, 26 in German, Italian, Portuguese and Spanish, 8 in Greek |
| OmniVoice | CC-BY-NC, personal use only | 1.35 GB | 641 | by description |

OmniVoice is not for commercial use, and its model card forbids cloning a voice without the speaker's permission. The site does not offer it on phones. The OpenRAIL-M use rules of Supertonic 3 apply to you when you use that model. The licence links are on the [notices page](site/notices.html).

## Status

The site is live at https://wasmvoice.com. The test site, https://test.wasmvoice.com, gets each change first.

Roadmap: version 2 adds timed narration from subtitles. You give an SRT or VTT file and get one audio track. The Subtitles tab in the page is switched off until then.

## Development

The site is plain JavaScript modules, HTML and CSS in `site/`, with no framework, no bundler and no npm dependencies.

### Start the local server

The local server is a Go program (Go 1.26) that builds to one static executable with all of `site/` inside it. Build the engine first (see below), because the executable holds what `site/` holds when it is built. Build it again after any change to `site/`.

    CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o bin/wasmvoice ./cmd/wasmvoice
    bin/wasmvoice [-addr 127.0.0.1:8590] [-mirror <dir>] [-dir <dir>] [-idle 3m]

It serves the site on `127.0.0.1:8590` with the cross-origin isolation headers. With `-mirror`, the URL `/hf-mirror/<path>` serves `<dir>/<path>`. With `-dir`, it serves that folder from disk instead of its built-in files, for example `-dir .deploy/site`, the deploy folder (make it with `node deploy/stage-site.mjs test`): only that folder has the `/source/` files and the Kokoro README that the notices link to.

To have systemd start the server on the first request and stop it after 3 idle minutes (socket activation, as a user service):

    bin/wasmvoice --install-systemd [-addr 127.0.0.1:8590] [-idle 3m] [-mirror <dir>] [-dir <dir>]

It copies the executable to `~/.local/bin/wasmvoice`, writes `wasmvoice.socket` and `wasmvoice.service` to `~/.config/systemd/user/` with the flags given, and runs `systemctl --user daemon-reload` and `systemctl --user enable --now wasmvoice.socket`. Then open http://127.0.0.1:8590. After a rebuild, the same command installs the new executable. `bin/wasmvoice --uninstall-systemd` stops and removes the socket and the service; it leaves the executable in `~/.local/bin`. Started without socket activation, the server runs until it is stopped.

### Build the engine

The engine files (`site/engine/<family>/`) and the AAC encoder (`site/codec/aac/aac.js` and `aac.wasm`) are not in git. Without them, `npm test` skips the tests that need them and says why. To build them on a Mac:

1. Emscripten, with emsdk in `.toolchain/emsdk`. The scripts use Python at `/opt/homebrew/bin/python3.14` (Emscripten needs 3.10 or newer) and CMake.

        git clone https://github.com/emscripten-core/emsdk.git .toolchain/emsdk
        cd .toolchain/emsdk && EMSDK_PYTHON=/opt/homebrew/bin/python3.14 ./emsdk install 6.0.13 && EMSDK_PYTHON=/opt/homebrew/bin/python3.14 ./emsdk activate 6.0.13; cd -

2. audio.cpp at the commit that `engine/families.json` pins, in `engine/.src/audio.cpp`:

        git init engine/.src/audio.cpp
        git -C engine/.src/audio.cpp fetch --depth 1 https://github.com/0xShug0/audio.cpp.git 5c3becb5bbab461a4e5bc7ec9eb4d67fa81a3222
        git -C engine/.src/audio.cpp checkout FETCH_HEAD

3. `engine/build.sh all` builds the four engine families into `site/engine/` (or one family: `engine/build.sh kokoro_tts`). It stops when the toolchain or the source is missing, or when their versions differ from `engine/families.json`. Then `node tools/check-engine-sizes.mjs` checks that every engine file is below 25 MiB.
4. `engine/aac/build.sh` fetches FFmpeg at the tag that `engine/aac/ffmpeg.json` pins and builds `site/codec/aac/`.

### Make the ready voice clips

    node tools/make-clips.mjs [--only <modelId>] [--force] [--headed]

It makes one short clip for each built-in voice of Supertonic 3, Kokoro and PocketTTS, with the site's own engine and encoder in headless Chrome, and writes `site/clips/` and `site/clips/clips.json`. Run it on the maintainer's Mac when the catalogue or the sample sentences change; `tests/clips.test.mjs` fails until the clips match the catalogue. It needs the engine files (see above) and a local copy of the models in `~/Desktop/audiobook-spike/models`. Commit the clips.

### Books and PDF

The site reads EPUB, TXT and text PDF files. PDF import uses pdf.js 6.5.438, which is vendored in the repository. A PDF without an outline gets one chapter for every 10 pages; a scanned PDF has no text and gets a message.

### Run the tests

    npm test

It runs the unit tests (`node --test "tests/**/*.test.mjs"`), then `tests/fresh-clone.last.mjs` on its own. That file runs the unit tests again in a copy of the tree without the built files. It runs last because two runs at the same time slow each other's timed tests.

### Run the browser checks

    npm run check

(or `node tools/browser/run.mjs`)

It starts its own server and a throwaway headless Chrome, runs the checks in `tests/browser/` and closes both. Flags:

- `--only <name>`: one check file (its stem, for example `stage-2`) or the checks whose name contains `<name>`.
- `--real-download`: download the models from Hugging Face. Without it, the runner uses the local copy in `~/Desktop/audiobook-spike/models` and stops when that folder is missing.
- `--epub <path>`: a book file for the checks that need one.
- `--phone`: run the checks marked `phone: true` in Chrome on a connected Android phone (USB debugging on).
- `--headed`: a Chrome window placed off-screen instead of headless Chrome.

The report (a summary, `report.json` and screenshots of failures) is written to `.browser-report/<time>/`.

### Deploy

Only on the maintainer's word, and the test site first.

    deploy/wr.sh deploy test                           # stages, scans, then deploys wasmvoice-test
    deploy/smoke.sh https://test.wasmvoice.com
    node deploy/smoke-page.mjs https://test.wasmvoice.com

`wr.sh` takes only `deploy test`, `deploy live`, `versions test` and `versions live`; any other form exits 2. It runs the wrangler executable named in `WRANGLER_BIN`, and stops with a message when that file is missing. The Cloudflare values come from `~/.config/wasmvoice/cloudflare.env`, or from the file named in `WASMVOICE_CF_ENV`. A deploy stages the site for its target (`node deploy/stage-site.mjs test|live`; the test site also gets `X-Robots-Tag: noindex`), runs the scan (`node deploy/scan.mjs --require-env`) and stops on any finding. The live site uses `deploy/wrangler.live.jsonc`.

Staging puts the upstream source of the engine files (audio.cpp, eSpeak-ng, FFmpeg) under `/source/`, made by `deploy/source-archives.mjs` and cached in `.deploy/source-cache/`. Cloudflare's Network Error Logging (the `NEL` and `Report-To` headers) stays on by the maintainer's decision; `smoke.sh` prints a note line that says whether they are present, and the privacy page says so.

## Licences

wasmvoice's own code is under the Apache-2.0 licence; see [LICENSE](LICENSE).

The site is built from third-party parts, each under its own licence:

- **Voice models** (Supertonic 3, Kokoro, PocketTTS, OmniVoice) are not in this repository. Your browser downloads them from Hugging Face, under the licences in the table above.
- **audio.cpp**, the engine, is Apache-2.0. It is built to WebAssembly from a pinned commit.
- **eSpeak-ng 1.52.0** (GPL-3.0-or-later) is linked into the Kokoro engine files only. Those files are distributed under the GPL-3.0, and their source is served at `/source/` on the site.
- **FFmpeg**, its native AAC encoder only (n9.1, unmodified source), is LGPL-2.1-or-later. It makes the M4A and M4B files and is in its own file, `site/codec/aac/aac.wasm`. See `site/codec/aac/README.txt`.
- **pdf.js 6.5.438** (Apache-2.0) reads PDF books. It is vendored, unchanged, in `site/vendor/pdfjs/`.

The full list, with the copyright lines of every library inside the engine files, is on the [notices page](site/notices.html) (`/notices.html` on the site).
