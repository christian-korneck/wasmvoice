// The Audiobooks tool: a dropped or chosen file becomes a book with the model for its language; the book view,
// its buttons, a new model, voice or language, the queue's progress and errors, and the pause of a phone in the
// background (spec 6.6).
import { defaultLanguage, supportsLanguage } from "../catalogue/catalogue.js";
import { makeM4b } from "../audio/encoder-client.js";
import { BookError } from "../books/book.js";
import { importBook } from "../books/import.js";
import { textAsFile } from "../books/txt.js";
import { deviceClass } from "../features.js";
import { addBookFromFile, bookSpaceNeeded } from "../jobs/add-book.js";
import { chunkCounts, chapterFile } from "../jobs/convert-book.js";
import { bookSampleText } from "../text/book-sample.js";
import { resumePoint } from "../player/playback.js";
import { createBookView, hasWork } from "./book-view.js";
import { dropFailuresLine } from "./messages.js";
import { loadChoice, saveChoice, pickModel } from "../voices/choice.js";

const DOWNLOAD_URL_MS = 60_000;
const PHONE_MESSAGE = "On a phone, the work pauses while the page is in the background. It goes on now.";

const $ = (id) => document.getElementById(id);

/**
 * @typedef {import("../store/shelf.js").ShelfItem} ShelfItem
 * @typedef {import("../voices/choice.js").Choice} Choice
 * @param {{
 *   entryFor: (modelId: string) => import("../catalogue/catalogue.js").ModelEntry | undefined,
 *   catalogue: { models: import("../catalogue/catalogue.js").ModelEntry[] },
 *   storage: Storage,
 *   recommendFor: (input: { purpose: "book", language: string }) => { recommendedId: string | null },
 *   openVoicePane: (options: { purpose: "book", language: string, textLength?: number, current?: Choice, title?: string,
 *     mode?: "book" | "new-book", bookId?: string, onLanguage?: (language: string) => Promise<{ language: string, current: Choice }>,
 *     onUse: (choice: Choice) => void }) => void,
 *   closeVoicePane: (bookId: string) => void,
 *   fallback: Choice,
 *   shelf: ReturnType<typeof import("../store/shelf.js").createShelf>,
 *   store: ReturnType<typeof import("../store/model-store.js").createModelStore>,
 *   queue: ReturnType<typeof import("../jobs/queue.js").createJobQueue>,
 *   player: ReturnType<typeof import("./player.js").createPlayer>,
 *   selection: { id: string | null, seq: number },
 *   checkSpace: (need: { model: number, output: number }, short: Error) => Promise<void>,
 *   showTool: (name: "books" | "text") => void,
 *   refreshLater: () => void,
 *   ownVoices?: () => import("../voices/choice.js").OwnVoice[],
 *   wakeLock?: ReturnType<typeof import("../device/wake-lock.js").createWakeLock>,
 *   listen: (input: { entry: import("../catalogue/catalogue.js").ModelEntry, language: string, voice: string, text?: string,
 *     signal: AbortSignal, onProgress: (progress: any) => void }) => Promise<{ wav: Uint8Array }>,
 * }} options `selection` is the page's selected item, shared with app.js; a newer `seq` ends an older selection.
 *   `closeVoicePane` closes the voice pane when it is open for that book.
 *   `storage` keeps the person's choice for books; `fallback` is the model of a book that no model speaks;
 *   `ownVoices` gives the person's voices as they are now.
 */
export function createBooksTool({
  entryFor, catalogue, storage, recommendFor, openVoicePane, closeVoicePane, fallback, shelf, store, queue, player, selection, checkSpace,
  showTool, refreshLater, listen, ownVoices = () => [], wakeLock = null,
}) {
  /** @type {Map<string, import("../jobs/convert-book.js").BookProgress>} the newest progress of a book in work */
  const live = new Map();
  /** @type {Map<string, Promise<{ blob: Blob, url: string } | null>>} book covers, read once */
  const covers = new Map();
  /** @type {Map<string, unknown>} why a book stopped; its view shows it until the book goes on */
  const errors = new Map();
  // Kept here too: a storage that throws keeps the choice for this visit.
  let choice = loadChoice(storage, "book");

  const dropStatus = $("drop-status");
  const view = createBookView({
    entryFor, catalogue, ownVoices, wakeLock,
    onPause: (item) => queue.pause(item.id).catch(showError),
    onContinue: (item) => goOn(item).catch(showError),
    onDownload: (item) => download(item).catch(showError),
    onRemove: (item) => remove(item).catch(showError),
    onPlay: (item, chapter) => playChapter(item, chapter).catch(showError),
    onRetry: (item, chapter) => retry(item, chapter).catch(showError),
    onRetryAll: (item) => retryAll(item).catch(showError),
    onVoice: (item, voice) => change(item, { voice }).catch(showError),
    onLanguage: (item, language) => changeLanguage(item, language).catch(showError),
    onChangeVoice: (item) => chooseVoice(item),
    onChoose: (item) => openChoosing(item.id).catch(showError),
    onStart: (item) => start(item.id, { modelId: item.modelId, voice: item.voice }).catch(showError),
  });

  function showError(error) {
    console.error(error);
    view.showError(error);
  }

  function setError(id, error) {
    errors.set(id, error);
    if (id === selection.id) view.showError(error);
  }

  function clearError(id) {
    errors.delete(id);
    if (id === selection.id) view.clearStatus();
  }

  /** The cover of a book; its object URL lives until the book is removed. */
  function coverOf(item) {
    if (!item.cover) return Promise.resolve(null);
    if (!covers.has(item.id)) {
      covers.set(item.id, shelf.readFile(item.id, item.cover).then((blob) => ({ blob, url: URL.createObjectURL(blob) }), () => null));
    }
    return covers.get(item.id);
  }
  function dropCover(id) {
    covers.get(id)?.then((cover) => cover && URL.revokeObjectURL(cover.url));
    covers.delete(id);
  }

  /**
   * @param {{ modelId: string, textLength: number, voice: string, language: string }} item
   * @param {{ modelId?: string, voice?: string, language?: string }} [next] the model, voice and language the book is about to get
   */
  async function checkBookSpace(item, { modelId = item.modelId, voice = item.voice, language = item.language } = {}) {
    const entry = entryFor(modelId);
    const need = bookSpaceNeeded({ textLength: item.textLength, entry, language, voice, modelStored: await store.isStored(entry, voice) });
    await checkSpace(need, new BookError("space", "the free space cannot hold this audiobook"));
  }

  /** The space check, then the queue. When the space is short, the book is paused (a "choosing" book keeps waiting) and keeps the message. */
  async function startBook(item) {
    try {
      await checkBookSpace(item);
    } catch (e) {
      if (item.state !== "paused" && item.state !== "choosing") await shelf.update(item.id, { state: "paused" });
      setError(item.id, e);
      refreshLater();
      return;
    }
    await queue.enqueueBook(item.id);
  }

  /** Continue: the reason the book stopped goes away. */
  async function goOn(item) {
    clearError(item.id);
    await startBook(item);
  }

  async function retry(item, chapter) {
    clearError(item.id);
    await shelf.updateChapter(item.id, chapter, { state: "waiting" });
    await queue.enqueueBook(item.id);
  }

  /** Every failed chapter goes back to "waiting" in one write, and the book joins the queue once. */
  async function retryAll(item) {
    clearError(item.id);
    await shelf.update(item.id, (latest) => ({
      chapters: latest.chapters.map((c) => (c.state === "failed" ? { ...c, state: "waiting" } : c)),
    }));
    await queue.enqueueBook(item.id);
  }

  const readerOf = (id) => (index) => shelf.readFile(id, chapterFile(index));

  /** Shows the book. An idle player (empty, or paused) loads the book's resume point without playing; what plays keeps playing. */
  async function select(item) {
    const seq = ++selection.seq;
    if (item.id !== selection.id) {
      view.clearStatus();
      if (errors.has(item.id)) view.showError(errors.get(item.id));
    }
    selection.id = item.id;
    showTool("books");
    refreshLater();
    if (player.current()?.id === item.id || player.playing()) return;
    const fresh = await shelf.get(item.id);
    const point = fresh && resumePoint(fresh);
    const cover = point && (await coverOf(fresh));
    if (!point || seq !== selection.seq || player.playing()) return;
    await player.playBook({ item: fresh, ...point, readChapter: readerOf(fresh.id), cover: cover?.blob ?? null, play: false });
  }

  async function playChapter(item, chapter) {
    const cover = await coverOf(item);
    await player.playBook({ item, chapter, readChapter: readerOf(item.id), cover: cover?.blob ?? null });
  }

  /** @returns {Promise<{ item: ShelfItem | null, failure: unknown }>} the new book, or null and what stopped it; a read failure is for the caller to show */
  async function addFile(file) {
    showTool("books");
    view.clearStatus();
    dropStatus.textContent = `Reading ${file.name}.`;
    dropStatus.classList.remove("error");
    try {
      const device = deviceClass();
      const { item, error } = await addBookFromFile({
        file, defaultLanguage: defaultLanguage(catalogue, device, navigator.language),
        catalogue, deviceClass: device, choice, ownVoices: ownVoices(), recommendFor, fallback, deps: { shelf, importBook },
      });
      await select(item);
      if (error) setError(item.id, error);
      return { item, failure: null };
    } catch (failure) {
      return { item: null, failure };
    } finally {
      refreshLater();
    }
  }

  /** @type {Map<string, string[]>} the drop of each new book: the ids of the "choosing" books dropped with it, in order */
  const drops = new Map();

  async function addFiles(files) {
    dropStatus.textContent = "";
    dropStatus.classList.remove("error");
    const added = [];
    const failures = [];
    for (const file of files) {
      const { item, failure } = await addFile(file);
      if (item?.state === "choosing") added.push(item.id);
      if (failure) failures.push({ name: file.name, error: failure });
    }
    dropStatus.textContent = "";
    dropStatus.classList.remove("error");
    if (files.length === 1 && failures.length === 1) showError(failures[0].error);
    else if (failures.length > 0) {
      dropStatus.textContent = dropFailuresLine(failures, files.length);
      dropStatus.classList.add("error");
    }
    for (const id of added) drops.set(id, added);
    if (added.length > 0) await openChoosing(added[0]);
  }

  /** The pane's "Hear it read from your book": the chosen voice reads the first lines of this book. */
  const bookSampleOf = (id) => async ({ entry, language, voice, signal, onProgress }) => {
    const text = bookSampleText(await shelf.readBookText(id), entry, language);
    if (text === null) throw new BookError("empty", "the book has no text to read");
    return listen({ entry, language, voice, text, signal, onProgress });
  };

  /** Shows the book and opens the voice pane for it; a book that is no longer "choosing" gets no pane. */
  async function openChoosing(id) {
    const item = await shelf.get(id);
    if (item?.state !== "choosing") return;
    await select(item);
    openVoicePane({
      purpose: "book",
      language: item.language,
      textLength: item.textLength,
      title: `Choose a voice for "${item.title}"`,
      current: { modelId: item.modelId, voice: item.voice },
      mode: "new-book",
      bookId: id,
      bookSample: bookSampleOf(id),
      onLanguage: (language) => chooseLanguage(id, language),
      onUse: (picked) => start(id, picked).catch(showError),
    });
  }

  /** Start: the choice is saved for books and for this book, the book goes to the queue, and the pane opens for the next one of its drop. */
  async function start(id, picked) {
    let item = await shelf.get(id);
    if (item?.state !== "choosing") return;
    choice = picked;
    saveChoice(storage, "book", picked);
    if (picked.modelId !== item.modelId || picked.voice !== item.voice) item = await setChoiceOf(item, picked);
    clearError(id);
    await startBook(item);
    await followChoice(id);
    refreshLater();
    if ((await shelf.get(id))?.state === "choosing") return;
    const drop = drops.get(id) ?? [];
    drops.delete(id);
    for (const next of drop) {
      if (next !== id && (await shelf.get(next))?.state === "choosing") return openChoosing(next);
    }
  }

  /** @param {ShelfItem} item a "choosing" book @param {{ modelId: string, voice: string, language?: string }} next */
  async function setChoiceOf(item, { modelId, voice, language = item.language }) {
    const counts = chunkCounts({ chapters: await shelf.readBookText(item.id), entry: entryFor(modelId), language });
    return shelf.setChoice(item.id, { modelId, voice, language, chunkCounts: counts });
  }

  /** Every other "choosing" book takes the newest saved choice, by the rule of a new book. */
  async function followChoice(exceptId) {
    for (const item of await shelf.list()) {
      if (item.kind !== "book" || item.state !== "choosing" || item.id === exceptId) continue;
      const picked = pickModel(catalogue, {
        language: item.language, deviceClass: deviceClass(), choice, ownVoices: ownVoices(),
        recommendation: recommendFor({ purpose: "book", language: item.language }),
      });
      if (!picked || (picked.modelId === item.modelId && picked.voice === item.voice)) continue;
      // Only a book that started in the meantime is left alone; any other failure shows.
      await setChoiceOf(item, picked).catch(async (e) => {
        if ((await shelf.get(item.id))?.state === "choosing") throw e;
      });
    }
  }

  /**
   * A new model, voice or language (what is not given stays): a book with work done asks first; then the space
   * check with the new model and voice, and the book starts again.
   * @param {ShelfItem} item @param {{ modelId?: string, voice?: string, language?: string }} next
   */
  async function change(item, next) {
    const fresh = await shelf.get(item.id);
    if (!fresh) return refreshLater();
    const { modelId = fresh.modelId, voice = fresh.voice, language = fresh.language } = next;
    if (modelId === fresh.modelId && voice === fresh.voice && language === fresh.language) return refreshLater();
    if (fresh.state === "choosing") {
      // No work exists: nothing to ask, no space check, no queue.
      clearError(fresh.id);
      await setChoiceOf(fresh, { modelId, voice, language });
      return refreshLater();
    }
    if (hasWork(fresh)) {
      const what = language !== fresh.language ? "language" : "voice";
      // No: the next drawing sets the lists back to the book's own values.
      if (!confirm(`Change the ${what}? The audiobook is made again from the start.`)) return refreshLater();
    }
    const counts = chunkCounts({ chapters: await shelf.readBookText(fresh.id), entry: entryFor(modelId), language });
    try {
      await checkBookSpace(fresh, { modelId, voice, language });
    } catch (e) {
      refreshLater();
      throw e;
    }
    // The bar empties first, so no position from the old audio is saved on the new book.
    if (player.current()?.id === fresh.id) player.clear();
    clearError(fresh.id);
    // The reset is one shelf call: it always settles and waits for no queue work.
    await queue.restart(fresh.id, () => shelf.resetBook(fresh.id, { modelId, voice, language, chunkCounts: counts }));
  }

  /** The pane's language list for a "choosing" book: the usual language change, then the book's new language and choice. */
  async function chooseLanguage(id, language) {
    const item = await shelf.get(id);
    if (!item) throw new Error("The book is gone.");
    await changeLanguage(item, language);
    const fresh = await shelf.get(id);
    return { language: fresh.language, current: { modelId: fresh.modelId, voice: fresh.voice } };
  }

  /** A new language keeps the book's model when it speaks the language (and its voice when that does too); else pickModel. */
  async function changeLanguage(item, language) {
    const device = deviceClass();
    const fresh = await shelf.get(item.id);
    const entry = fresh && entryFor(fresh.modelId);
    // A paused book that no model spoke has no voice to keep: it waits for a choice like a new book.
    if (fresh?.state === "paused" && !hasWork(fresh) && !(entry && supportsLanguage(entry, fresh.language))) {
      const taken = pickModel(catalogue, {
        language, deviceClass: device, choice, ownVoices: ownVoices(), recommendation: recommendFor({ purpose: "book", language }),
      });
      if (!taken) return refreshLater();
      const counts = chunkCounts({ chapters: await shelf.readBookText(fresh.id), entry: entryFor(taken.modelId), language });
      await shelf.backToChoosing(fresh.id, { ...taken, language, chunkCounts: counts });
      clearError(fresh.id);
      await openChoosing(fresh.id);
      return refreshLater();
    }
    const own = { modelId: item.modelId, voice: item.voice };
    const mine = ownVoices();
    const picked = pickModel(catalogue, { language, deviceClass: device, choice: own, ownVoices: mine, recommendation: { recommendedId: null } })
      ?? pickModel(catalogue, { language, deviceClass: device, choice, ownVoices: mine, recommendation: recommendFor({ purpose: "book", language }) });
    // The list offers only languages that a model speaks; without one the lists go back.
    if (!picked) return refreshLater();
    await change(item, { ...picked, language });
  }

  /** "Change voice": the pane for this book's language; `Use this voice` saves the choice for books and changes the book. */
  function chooseVoice(item) {
    openVoicePane({
      purpose: "book",
      mode: "book",
      bookId: item.id,
      bookSample: bookSampleOf(item.id),
      language: item.language,
      textLength: item.textLength,
      current: { modelId: item.modelId, voice: item.voice },
      onUse: (picked) => {
        choice = picked;
        saveChoice(storage, "book", picked);
        change(item, picked).catch(showError);
        followChoice(item.id).then(refreshLater, showError);
      },
    });
  }

  async function download(item) {
    const chapters = await Promise.all(item.chapters.map(async (c, i) => ({ title: c.title, file: await readerOf(item.id)(i) })));
    const cover = await coverOf(item);
    const m4b = await makeM4b({
      chapters,
      title: item.title,
      author: item.author ?? "",
      cover: cover && { type: item.cover === "cover.png" ? "image/png" : "image/jpeg", blob: cover.blob },
    });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(m4b);
    link.download = `${item.title}.m4b`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), DOWNLOAD_URL_MS);
  }

  async function remove(item) {
    if (!confirm("Remove this book and its audio?")) return refreshLater();
    closeVoicePane(item.id);
    // The bar empties first, so no position of this book is saved afterwards.
    if (player.current()?.id === item.id) player.clear();
    if (item.id === selection.id) {
      selection.seq++;
      selection.id = null;
    }
    try {
      await queue.remove(item.id);
    } finally {
      live.delete(item.id);
      errors.delete(item.id);
      drops.delete(item.id);
      dropCover(item.id);
      refreshLater();
    }
  }

  // A book file: chosen with a button (the drop zone's, or "+ Add a book" on a phone), or dropped anywhere on
  // the page. A file dropped outside the zone would otherwise open in the tab and end the work in it.
  const drop = $("drop");
  const fileInput = $("book-file");
  for (const id of ["choose-book", "add-book"]) $(id).onclick = () => fileInput.click();
  fileInput.onchange = () => {
    const files = [...fileInput.files];
    fileInput.value = "";
    addFiles(files).catch(showError);
  };
  // Pasted text: the dialog's title and text become a TXT book, by the same way as a chosen file.
  const pasteDialog = $("paste-dialog");
  const pasteTitle = $("paste-title");
  const pasteText = $("paste-text");
  const pasteMake = $("paste-make");
  pasteText.oninput = () => { pasteMake.disabled = pasteText.value.trim() === ""; };
  for (const id of ["paste-book", "paste-book-phone"]) {
    $(id).onclick = () => {
      pasteDialog.showModal();
      pasteText.focus();
    };
  }
  $("paste-cancel").onclick = () => pasteDialog.close();
  pasteMake.onclick = () => {
    const file = textAsFile({ title: pasteTitle.value, text: pasteText.value });
    pasteDialog.close();
    pasteTitle.value = "";
    pasteText.value = "";
    pasteMake.disabled = true;
    addFiles([file]).catch(showError);
  };

  const carriesFiles = (event) => event.dataTransfer?.types.includes("Files") === true;
  drop.addEventListener("dragover", (event) => carriesFiles(event) && drop.classList.add("over"));
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  document.addEventListener("dragover", (event) => {
    if (carriesFiles(event)) event.preventDefault();
  });
  document.addEventListener("drop", (event) => {
    drop.classList.remove("over");
    if (!carriesFiles(event)) return;
    event.preventDefault();
    addFiles([...event.dataTransfer.files]).catch(showError);
  });

  // A phone can stop a background tab: the queue is held (the book in work pauses at its run boundary and
  // no other book starts) and goes on when the page is back. On a computer the engine lock keeps it working.
  let held = false;
  /** @type {string | null} the book in work when the page went to the background: the page says so when it is back */
  let working = null;
  document.addEventListener("visibilitychange", () => {
    if (deviceClass() !== "phone") return;
    if (document.visibilityState === "hidden") {
      if (held) return;
      held = true;
      const id = queue.converting();
      working = id !== null && !queue.pausing(id) ? id : null;
      queue.hold();
    } else if (held) {
      held = false;
      const id = working;
      working = null;
      queue.release().then(async () => {
        // Only on that book's own view, and only when it goes on (it may have ended meanwhile).
        if (id === null || id !== selection.id || $("books-pane").hidden) return;
        const state = (await shelf.get(id))?.state;
        if ((state === "converting" || state === "waiting") && id === selection.id) view.showMessage(PHONE_MESSAGE);
      }).catch(showError);
    }
  });

  return {
    select,

    remove,

    showError,

    /** @param {ShelfItem[]} books @returns {Promise<Map<string, string>>} the cover object URLs by book id */
    async coverUrls(books) {
      const urls = new Map();
      for (const [i, cover] of (await Promise.all(books.map(coverOf))).entries()) {
        if (cover) urls.set(books[i].id, cover.url);
      }
      return urls;
    },

    /** Draws the selected book, or the empty view. @param {ShelfItem | null} item @param {Map<string, string>} coverUrls */
    show(item, coverUrls) {
      if (!item) return view.hide();
      view.show(item, { cover: coverUrls.get(item.id) ?? null, live: live.get(item.id) ?? null, pausing: queue.pausing(item.id) });
    },

    /** Progress shows at once without a storage read; any other change draws the shelf and the book again. */
    onQueueChange({ id, progress, error }) {
      if (progress && progress.phase !== "chapter") {
        live.set(id, progress);
        if (id === selection.id) view.progress(progress);
        return;
      }
      live.delete(id);
      if (error) {
        console.error(error);
        setError(id, error);
      }
      refreshLater();
    },
  };
}
