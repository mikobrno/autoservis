import { revalidatePath } from 'next/cache';
import { siteUrl } from '@/lib/contact';
import type { Job, JobImage } from '@/lib/jobs';
import { jobsBlobStore, loadJobs, photoBlobStore, readJson, saveJobs } from '@/lib/jobsStore';
import { getService, services } from '@/lib/services';

/**
 * Administrace zakázek přes Telegram. Dennis napíše botovi „?“ a dostane menu:
 * přidat zakázku (bot se postupně zeptá na auto, popis a fotky), upravit,
 * skrýt nebo smazat. Změna je na webu hned – bot po uložení nechá stránky
 * přegenerovat.
 *
 * Fotek může být u zakázky víc (nejvýš MAX_PHOTOS), první je hlavní. Popisek,
 * který Dennis napíše k fotce v Telegramu, se ukáže na webu u fotky.
 *
 * Pouští jen chat z TELEGRAM_CHAT_ID (a případně další ID v TELEGRAM_ADMIN_IDS,
 * oddělená čárkou). Rozdělaný krok si pamatuje v Netlify Blobs (`state/<chat>`).
 * Texty bota Dennisovi tykají, na web se nedostanou.
 */

type TextField = 'car' | 'title' | 'problem' | 'work' | 'takeaway';

const FIELDS: Record<TextField, { label: string; ask: string; max: number }> = {
  car: { label: 'Auto', ask: 'Jaké auto? Značka a model, třeba „Škoda Octavia 3“.', max: 40 },
  title: { label: 'Nadpis', ask: 'Krátký nadpis zakázky, třeba „Tlumiče a olej v DSG“.', max: 80 },
  problem: { label: 'Co zákazník řešil', ask: 'Co zákazník řešil? Jedna nebo dvě věty.', max: 300 },
  work: {
    label: 'Co jsem udělal',
    ask: 'Co jsi na autě udělal? Každou věc napiš na nový řádek a piš za sebe („Vyměnil jsem…“).',
    max: 1500,
  },
  takeaway: { label: 'Ponaučení', ask: 'Ponaučení pro ostatní řidiče, jedna věta. Nemusí být.', max: 300 },
};
const ADD_ORDER: TextField[] = ['car', 'title', 'problem', 'work', 'takeaway'];

/** Štítek na kartě zakázky podle vybrané služby. */
const SERVICE_TAGS: Record<string, string> = {
  diagnostika: 'diagnostika',
  'vymena-oleje': 'olej',
  brzdy: 'brzdy',
  podvozek: 'podvozek',
  'opravy-motoru': 'motor',
  'priprava-na-stk': 'STK',
};

/** Víc fotek k jedné zakázce nebereme (a Telegram víc nepošle v jednom albu). */
const MAX_PHOTOS = 10;
/** Jak dlouho po uložení fotky počkat, jestli nepřijde další z téhož alba. */
const ALBUM_SETTLE_MS = 1500;

type Draft = {
  car?: string;
  title?: string;
  problem?: string;
  work?: string[];
  takeaway?: string;
  serviceSlug?: string;
  photos?: JobImage[];
};

type State = {
  mode?: 'add' | 'edit';
  /** Na co bot právě čeká. */
  wait?: TextField | 'service' | 'photos' | 'preview';
  draft?: Draft;
  /** Upravovaná zakázka. */
  slug?: string;
  /** Zakázky v naposledy poslaném seznamu (tlačítka nesou jen pořadí). */
  slugs?: string[];
  /** Fotky upravované zakázky tak, jak je bot naposledy ukázal (tlačítka nesou jen pořadí). */
  photoSrcs?: string[];
};

type Button = { text: string; callback_data: string };
type TgMessage = {
  message_id: number;
  chat: { id: number };
  text?: string;
  caption?: string;
  photo?: Array<{ file_id: string }>;
  document?: { file_id: string; mime_type?: string };
};
type TgUpdate = {
  message?: TgMessage;
  callback_query?: { id: string; data?: string; message?: { chat: { id: number }; message_id: number } };
};

const esc = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

async function tg<T = unknown>(method: string, body: Record<string, unknown>): Promise<T> {
  const response = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = (await response.json()) as { ok: boolean; result: T; description?: string };
  if (!json.ok) throw new Error(`Telegram ${method}: ${json.description}`);
  return json.result;
}

const send = (chatId: number, text: string, buttons?: Button[][]) =>
  tg('sendMessage', {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
    ...(buttons ? { reply_markup: { inline_keyboard: buttons } } : {}),
  });

const stateKey = (chatId: number) => `state/${chatId}`;
const getState = async (chatId: number) => (await readJson<State>(jobsBlobStore(), stateKey(chatId))) ?? {};
const setState = (chatId: number, state: State) => jobsBlobStore().setJSON(stateKey(chatId), state);

const isAdmin = (chatId: number) =>
  [process.env.TELEGRAM_CHAT_ID, ...(process.env.TELEGRAM_ADMIN_IDS ?? '').split(',')]
    .map((id) => id?.trim())
    .filter(Boolean)
    .includes(String(chatId));

const slugify = (text: string) =>
  text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '');

const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Prague' });

const deletePhoto = async (src?: string) => {
  if (src?.startsWith('/foto/')) await photoBlobStore().delete(src.slice('/foto/'.length)).catch(() => {});
};

const photoWord = (count: number) => (count === 1 ? 'fotku' : count >= 2 && count <= 4 ? 'fotky' : 'fotek');

/** Popis fotky pro nevidomé a vyhledávače. Bot ho skládá sám, proto ho při změně auta umí přepsat. */
const photoAlt = (car: string, caption?: string) => (caption ? `${car} – ${caption}` : `${car} v dílně`);

/*
 * Fotky poslané v rozdělaném kroku. Každá má v úložišti vlastní klíč
 * (`upload/<chat>/<id zprávy>`): Telegram posílá album jako několik zpráv
 * naráz, takže společný seznam ve stavu by si souběžné požadavky přepisovaly.
 * Pořadí klíčů = pořadí, v jakém Dennis fotky poslal.
 */
type Upload = { key: string; photo: Omit<JobImage, 'alt'> };
const uploadPrefix = (chatId: number) => `upload/${chatId}/`;
const uploadKey = (chatId: number, messageId: number) => `${uploadPrefix(chatId)}${String(messageId).padStart(12, '0')}`;

async function listUploads(chatId: number): Promise<Upload[]> {
  const store = jobsBlobStore();
  const { blobs } = await store.list({ prefix: uploadPrefix(chatId) });
  const keys = blobs.map((blob) => blob.key).sort();
  const items = await Promise.all(keys.map(async (key) => ({ key, photo: await readJson<Upload['photo']>(store, key) })));
  return items.filter((item): item is Upload => Boolean(item.photo));
}

/** Smaže rozpracované fotky. `keepPhotos` = jen záznamy, fotky už patří zakázce. */
async function clearUploads(chatId: number, { keepPhotos = false } = {}) {
  const uploads = await listUploads(chatId);
  await Promise.all(
    uploads.map(async ({ key, photo }) => {
      if (!keepPhotos) await deletePhoto(photo.src);
      await jobsBlobStore().delete(key);
    }),
  );
}

/** Změna zakázek se má na webu projevit hned, ne až po vypršení cache. */
const refreshSite = () => revalidatePath('/', 'layout');

const CANCEL: Button = { text: 'Zrušit', callback_data: 'menu' };
const BACK_TO_PHOTOS: Button = { text: 'Zrušit', callback_data: 'f:photos' };

const menu = (chatId: number, intro = 'Co chceš udělat?') =>
  send(chatId, intro, [
    [{ text: '➕ Přidat zakázku', callback_data: 'add' }],
    [{ text: '✏️ Upravit nebo smazat zakázku', callback_data: 'list' }],
  ]);

const serviceButtons = (): Button[][] => [
  ...services.map((service) => [{ text: service.name, callback_data: `svc:${service.slug}` }]),
  [{ text: 'Žádná z nich', callback_data: 'svc:none' }],
];

const describe = (job: Draft & { date?: string; hidden?: boolean; images?: JobImage[] }) =>
  [
    `<b>${esc(job.car ?? '')} – ${esc(job.title ?? '')}</b>${job.hidden ? ' (skrytá)' : ''}`,
    '',
    `<b>Co zákazník řešil:</b> ${esc(job.problem ?? '')}`,
    '<b>Co jsem udělal:</b>',
    ...(job.work ?? []).map((item) => `• ${esc(item)}`),
    ...(job.takeaway ? [`<b>Ponaučení:</b> ${esc(job.takeaway)}`] : []),
    `<b>Služba:</b> ${esc(getService(job.serviceSlug ?? '')?.name ?? 'žádná')}`,
    `<b>Fotky:</b> ${(job.images ?? job.photos ?? []).length}`,
  ].join('\n');

/** Zkontroluje a uloží textovou odpověď do zakázky. Vrací text chyby, nebo null. */
function applyText(target: Draft, field: TextField, raw: string): string | null {
  const text = raw.trim();
  if (!text) return 'Napiš to prosím textem.';
  if (text.length > FIELDS[field].max) return `To je moc dlouhé (nejvýš ${FIELDS[field].max} znaků). Zkus to zkrátit.`;
  if (field === 'work') {
    const items = text
      .split('\n')
      .map((line) => line.replace(/^\s*(?:[-•*–]|\d+[.)])\s*/, '').trim())
      .filter(Boolean);
    if (!items.length) return 'Napiš aspoň jednu věc, kterou jsi udělal.';
    target.work = items.slice(0, 8);
  } else {
    target[field] = text.replace(/\s+/g, ' ');
  }
  return null;
}

/** Stáhne fotku z Telegramu do úložiště. Vrátí ji bez popisu (alt doplní až zakázka). */
async function storePhoto(message: TgMessage, nameHint: string): Promise<Omit<JobImage, 'alt'> | null> {
  const isImageFile = message.document?.mime_type?.startsWith('image/');
  const photoId = message.photo?.at(-1)?.file_id;
  const fileId = photoId ?? (isImageFile ? message.document?.file_id : undefined);
  if (!fileId) return null;

  const file = await tg<{ file_path: string }>('getFile', { file_id: fileId });
  const response = await fetch(`https://api.telegram.org/file/bot${process.env.TELEGRAM_BOT_TOKEN}/${file.file_path}`);
  if (!response.ok) throw new Error(`stažení fotky ${response.status}`);

  const ext = (file.file_path.split('.').pop() ?? 'jpg').toLowerCase();
  const safeExt = ['jpg', 'jpeg', 'png', 'webp'].includes(ext) ? ext : 'jpg';
  const name = `${slugify(nameHint) || 'zakazka'}-${Math.random().toString(36).slice(2, 8)}.${safeExt}`;
  await photoBlobStore().set(name, await response.arrayBuffer());

  const caption = message.caption?.replace(/\s+/g, ' ').trim().slice(0, 60).trim();
  return {
    src: `/foto/${name}`,
    ...(caption ? { caption } : {}),
    // Jen fotka (ne soubor) jde botem poslat zpátky jako náhled.
    ...(photoId ? { telegramFileId: photoId } : {}),
  };
}

/** Náhled fotek v chatu, očíslovaný podle pořadí na webu. Když se nepovede, nevadí. */
async function sendAlbum(chatId: number, images: JobImage[]) {
  const media = images.slice(0, MAX_PHOTOS).map((image, index) => ({
    type: 'photo',
    media: image.telegramFileId ?? `${siteUrl}${image.src}`,
    caption: `${index + 1}${index === 0 ? ' (hlavní)' : ''}${image.caption ? ` – ${image.caption}` : ''}`,
  }));
  try {
    if (media.length === 1) await tg('sendPhoto', { chat_id: chatId, photo: media[0].media, caption: media[0].caption });
    else if (media.length > 1) await tg('sendMediaGroup', { chat_id: chatId, media });
  } catch (error) {
    console.error('Telegram bot, náhled fotek:', error instanceof Error ? error.message : error);
  }
}

const photoList = (images: JobImage[]) =>
  images
    .map((image, index) => `${index + 1}${index === 0 ? ' (hlavní)' : ''}${image.caption ? ` – ${esc(image.caption)}` : ''}`)
    .join('\n');

/** Výzva k poslání fotek. Staré rozpracované fotky z dřívějška zahodí. */
async function askPhotos(chatId: number, state: State, have: number) {
  await clearUploads(chatId);
  await setState(chatId, { ...state, wait: 'photos' });
  const room = MAX_PHOTOS - have;
  return send(
    chatId,
    [
      have
        ? `Pošli fotky, které chceš přidat (ještě se vejde ${room}).`
        : `Teď pošli fotky z dílny. Klidně víc najednou (nejvýš ${MAX_PHOTOS}), třeba jak to vypadalo před opravou a po ní. První fotka bude hlavní.`,
      'Když k fotce napíšeš popisek (třeba „před“ nebo „po“), ukáže se na webu u fotky.',
      'Pozor, ať na fotkách není vidět SPZ.',
    ].join('\n\n'),
    [[state.mode === 'edit' ? BACK_TO_PHOTOS : CANCEL]],
  );
}

/** Odpověď na poslané fotky: kolik jich bot má a tlačítko Hotovo. */
const askUploadsDone = (chatId: number, count: number, state: State, intro = '') =>
  send(
    chatId,
    `${intro}Mám ${count} ${photoWord(count)}. Můžeš poslat další. Až budeš mít všechny, zkontroluj, že na žádné není čitelná SPZ, a dej Hotovo.`,
    [
      [{ text: '✅ Hotovo, SPZ není vidět', callback_data: `up:${count}` }],
      [{ text: '🔁 Zahodit a poslat znovu', callback_data: 'up:redo' }],
      [state.mode === 'edit' ? BACK_TO_PHOTOS : CANCEL],
    ],
  );

const jobMenu = (chatId: number, job: Job) =>
  send(chatId, `${describe(job)}\n\nCo chceš změnit?`, [
    [
      { text: 'Auto', callback_data: 'f:car' },
      { text: 'Nadpis', callback_data: 'f:title' },
    ],
    [
      { text: 'Co zákazník řešil', callback_data: 'f:problem' },
      { text: 'Co jsem udělal', callback_data: 'f:work' },
    ],
    [
      { text: 'Ponaučení', callback_data: 'f:takeaway' },
      { text: 'Služba', callback_data: 'f:service' },
    ],
    [{ text: `📷 Fotky (${job.images.length})`, callback_data: 'f:photos' }],
    [
      { text: job.hidden ? 'Zobrazit na webu' : 'Skrýt z webu', callback_data: 'hide' },
      { text: 'Smazat', callback_data: 'del' },
    ],
    [{ text: 'Hotovo', callback_data: 'menu' }],
  ]);

/** Další otázka při přidávání zakázky. */
async function askNext(chatId: number, state: State) {
  const draft = state.draft ?? {};
  const next = ADD_ORDER.find((field) => draft[field] === undefined);
  if (next) {
    await setState(chatId, { ...state, wait: next });
    const skip: Button[] = next === 'takeaway' ? [{ text: 'Přeskočit', callback_data: 'skip' }] : [];
    return send(chatId, FIELDS[next].ask, [[...skip, CANCEL]]);
  }
  if (draft.serviceSlug === undefined) {
    await setState(chatId, { ...state, wait: 'service' });
    return send(chatId, 'Ke které službě zakázka patří?', serviceButtons());
  }
  if (!draft.photos?.length) return askPhotos(chatId, state, 0);
  await setState(chatId, { ...state, wait: 'preview' });
  await sendAlbum(chatId, draft.photos);
  return send(chatId, `Takhle to bude na webu:\n\n${describe(draft)}`, [
    [{ text: '✅ Zveřejnit', callback_data: 'pub' }],
    [CANCEL],
  ]);
}

async function publish(chatId: number, draft: Draft) {
  const jobs = await loadJobs({ strict: true });
  const base = slugify(`${draft.car} ${draft.title}`) || 'zakazka';
  let slug = base;
  for (let n = 2; jobs.some((job) => job.slug === slug); n++) slug = `${base}-${n}`;

  const tag = SERVICE_TAGS[draft.serviceSlug ?? ''];
  const job: Job = {
    slug,
    car: draft.car!,
    title: draft.title!,
    date: today(),
    problem: draft.problem!,
    work: draft.work!,
    ...(draft.takeaway ? { takeaway: draft.takeaway } : {}),
    tags: tag ? [tag] : [],
    images: draft.photos!.map((photo) => ({ ...photo, alt: photoAlt(draft.car!, photo.caption) })),
    ...(draft.serviceSlug ? { serviceSlug: draft.serviceSlug } : {}),
  };
  await saveJobs([job, ...jobs]);
  refreshSite();
  await setState(chatId, {});
  await send(chatId, `Hotovo, zakázka je na webu:\n${siteUrl}/nase-prace/${slug}`);
  return menu(chatId, 'Ještě něco?');
}

/** Menu fotek upravované zakázky: náhled s čísly a co s nimi jde udělat. */
async function photosMenu(chatId: number, job: Job) {
  const images = job.images;
  await setState(chatId, { mode: 'edit', slug: job.slug, photoSrcs: images.map((image) => image.src) });
  await sendAlbum(chatId, images);
  const many = images.length > 1;
  return send(
    chatId,
    [
      `Zakázka má ${images.length} ${photoWord(images.length)}, v tomhle pořadí jsou i na webu:`,
      photoList(images),
      ...(many ? [] : ['', 'Jedinou fotku odebrat nejde. Když ji chceš vyměnit, přidej novou a starou pak odeber.']),
    ].join('\n'),
    [
      ...(images.length < MAX_PHOTOS ? [[{ text: '➕ Přidat fotky', callback_data: 'ph:add' }]] : []),
      ...(many
        ? [
            [{ text: '⭐ Vybrat hlavní fotku', callback_data: 'ph:main' }],
            [{ text: '🗑 Odebrat fotku', callback_data: 'ph:del' }],
          ]
        : []),
      [{ text: '↩️ Zpět', callback_data: 'j:keep' }],
    ],
  );
}

/** Tlačítka s čísly fotek, po pěti v řádku. */
const numberButtons = (count: number, prefix: string): Button[][] => {
  const rows: Button[][] = [];
  for (let index = 0; index < count; index++) {
    if (index % 5 === 0) rows.push([]);
    rows.at(-1)!.push({ text: String(index + 1), callback_data: `${prefix}:${index}` });
  }
  return [...rows, [BACK_TO_PHOTOS]];
};

/** Uloží změnu jedné zakázky a ukáže její menu (nebo menu jejích fotek). */
async function updateJob(chatId: number, slug: string, change: (job: Job) => void, after: 'job' | 'photos' = 'job') {
  const jobs = await loadJobs({ strict: true });
  const job = jobs.find((item) => item.slug === slug);
  if (!job) return menu(chatId, 'Tu zakázku už nemůžu najít.');
  change(job);
  await saveJobs(jobs);
  refreshSite();
  await setState(chatId, { mode: 'edit', slug });
  await send(chatId, 'Uloženo, na webu je to změněné.');
  return after === 'photos' ? photosMenu(chatId, job) : jobMenu(chatId, job);
}

/** Dennis potvrdil poslané fotky (a že na nich není SPZ). */
async function acceptUploads(chatId: number, state: State, expected: number) {
  const uploads = await listUploads(chatId);
  if (!uploads.length) return send(chatId, 'Zatím nemám žádnou fotku. Pošli ji prosím.', [[CANCEL]]);
  // Mezitím dorazila další fotka z alba – ať Dennis potvrzuje to, co opravdu vidí.
  if (uploads.length !== expected) return askUploadsDone(chatId, uploads.length, state, 'Mezitím přišly další fotky. ');

  const have = state.mode === 'edit' ? (state.photoSrcs?.length ?? 0) : 0;
  const accepted = uploads.slice(0, MAX_PHOTOS - have);
  const extra = uploads.slice(accepted.length);
  await Promise.all(extra.map(({ photo }) => deletePhoto(photo.src)));
  await clearUploads(chatId, { keepPhotos: true });
  const note = extra.length ? `Víc než ${MAX_PHOTOS} fotek se k zakázce nevejde, posledních ${extra.length} jsem vynechal.` : '';

  if (state.mode === 'add' && state.draft) {
    if (note) await send(chatId, note);
    const photos = accepted.map(({ photo }) => ({ ...photo, alt: photoAlt(state.draft!.car ?? '', photo.caption) }));
    return askNext(chatId, { mode: 'add', draft: { ...state.draft, photos } });
  }
  if (state.mode === 'edit' && state.slug) {
    if (note) await send(chatId, note);
    return updateJob(
      chatId,
      state.slug,
      (job) => {
        job.images.push(...accepted.map(({ photo }) => ({ ...photo, alt: photoAlt(job.car, photo.caption) })));
      },
      'photos',
    );
  }
  return menu(chatId);
}

async function reset(chatId: number, state: State) {
  // Fotky rozdělané zakázky, která se nezveřejnila, v úložišti nenecháváme.
  if (state.mode === 'add') await Promise.all((state.draft?.photos ?? []).map((photo) => deletePhoto(photo.src)));
  await clearUploads(chatId);
  await setState(chatId, {});
}

async function onCallback(chatId: number, data: string, state: State) {
  if (data === 'menu') {
    await reset(chatId, state);
    return menu(chatId);
  }
  if (data === 'add') {
    await reset(chatId, state);
    return askNext(chatId, { mode: 'add', draft: {} });
  }
  if (data === 'list') {
    await reset(chatId, state);
    const jobs = (await loadJobs({ strict: true })).sort((a, b) => b.date.localeCompare(a.date)).slice(0, 30);
    if (!jobs.length) return menu(chatId, 'Zatím tu není žádná zakázka.');
    await setState(chatId, { mode: 'edit', slugs: jobs.map((job) => job.slug) });
    return send(chatId, 'Kterou zakázku?', [
      ...jobs.map((job, index) => [
        { text: `${job.hidden ? '(skrytá) ' : ''}${job.car} – ${job.title}`.slice(0, 60), callback_data: `j:${index}` },
      ]),
      [CANCEL],
    ]);
  }
  if (data.startsWith('j:') && state.slugs) {
    const slug = state.slugs[Number(data.slice(2))];
    const job = (await loadJobs({ strict: true })).find((item) => item.slug === slug);
    if (!job) return menu(chatId, 'Tu zakázku už nemůžu najít.');
    await setState(chatId, { mode: 'edit', slug });
    return jobMenu(chatId, job);
  }

  // --- přidávání
  if (state.mode === 'add' && state.draft) {
    if (data === 'skip' && state.wait === 'takeaway') {
      return askNext(chatId, { ...state, draft: { ...state.draft, takeaway: '' } });
    }
    if (data.startsWith('svc:') && state.wait === 'service') {
      const slug = data.slice(4);
      return askNext(chatId, { ...state, draft: { ...state.draft, serviceSlug: slug === 'none' ? '' : slug } });
    }
    if (data === 'pub' && state.wait === 'preview') return publish(chatId, state.draft);
  }

  // --- poslané fotky (při přidávání zakázky i při přidávání fotek k hotové)
  if (state.wait === 'photos' && state.mode) {
    if (data === 'up:redo') {
      await clearUploads(chatId);
      return send(chatId, 'Dobře, fotky jsem zahodil. Pošli je znovu, třeba s rozmazanou SPZ.', [
        [state.mode === 'edit' ? BACK_TO_PHOTOS : CANCEL],
      ]);
    }
    if (/^up:\d+$/.test(data)) return acceptUploads(chatId, state, Number(data.slice(3)));
  }

  // --- úprava
  if (state.mode === 'edit' && state.slug) {
    const slug = state.slug;
    if (data.startsWith('f:')) {
      const field = data.slice(2);
      if (field === 'service') {
        await setState(chatId, { mode: 'edit', slug, wait: 'service' });
        return send(chatId, 'Ke které službě zakázka patří?', serviceButtons());
      }
      if (field === 'photos') {
        await clearUploads(chatId);
        const job = (await loadJobs({ strict: true })).find((item) => item.slug === slug);
        return job ? photosMenu(chatId, job) : menu(chatId, 'Tu zakázku už nemůžu najít.');
      }
      if (field in FIELDS) {
        await setState(chatId, { mode: 'edit', slug, wait: field as TextField });
        const clear: Button[] = field === 'takeaway' ? [{ text: 'Smazat ponaučení', callback_data: 'skip' }] : [];
        return send(chatId, FIELDS[field as TextField].ask, [[...clear, CANCEL]]);
      }
    }
    if (data === 'skip' && state.wait === 'takeaway') {
      return updateJob(chatId, slug, (job) => {
        delete job.takeaway;
      });
    }
    if (data.startsWith('svc:') && state.wait === 'service') {
      const service = data.slice(4);
      return updateJob(chatId, slug, (job) => {
        const oldTag = SERVICE_TAGS[job.serviceSlug ?? ''];
        if (service === 'none') delete job.serviceSlug;
        else job.serviceSlug = service;
        // Štítek měníme jen tam, kde ho bot sám vytvořil (jediný štítek podle služby).
        if (job.tags.length === 0 || (job.tags.length === 1 && job.tags[0] === oldTag)) {
          job.tags = SERVICE_TAGS[service] ? [SERVICE_TAGS[service]] : [];
        }
      });
    }
    if (data === 'ph:add' && state.photoSrcs) {
      return askPhotos(chatId, { mode: 'edit', slug, photoSrcs: state.photoSrcs }, state.photoSrcs.length);
    }
    if (data === 'ph:main' && state.photoSrcs) {
      return send(chatId, 'Která fotka má být hlavní? Ukáže se na kartě zakázky.', numberButtons(state.photoSrcs.length, 'pm'));
    }
    if (data === 'ph:del' && state.photoSrcs) {
      return send(chatId, 'Kterou fotku odebrat?', numberButtons(state.photoSrcs.length, 'pd'));
    }
    if (/^p[md]:\d+$/.test(data) && state.photoSrcs) {
      const src = state.photoSrcs[Number(data.slice(3))];
      if (!src) return menu(chatId, 'Tohle tlačítko už neplatí. Co chceš udělat?');
      if (data.startsWith('pm:')) {
        return updateJob(
          chatId,
          slug,
          (job) => {
            const index = job.images.findIndex((image) => image.src === src);
            if (index > 0) job.images.unshift(...job.images.splice(index, 1));
          },
          'photos',
        );
      }
      let removed = false;
      const result = await updateJob(
        chatId,
        slug,
        (job) => {
          if (job.images.length < 2) return;
          const before = job.images.length;
          job.images = job.images.filter((image) => image.src !== src);
          removed = job.images.length < before;
        },
        'photos',
      );
      if (removed) await deletePhoto(src);
      return result;
    }
    if (data === 'hide') {
      return updateJob(chatId, slug, (job) => {
        if (job.hidden) delete job.hidden;
        else job.hidden = true;
      });
    }
    if (data === 'del') {
      return send(chatId, 'Opravdu smazat? Nejde to vrátit. Jestli ji chceš jen schovat, dej „Skrýt z webu“.', [
        [{ text: 'Ano, smazat', callback_data: 'delyes' }],
        [{ text: 'Ne, nechat', callback_data: `j:keep` }],
      ]);
    }
    if (data === 'j:keep') {
      const job = (await loadJobs({ strict: true })).find((item) => item.slug === slug);
      return job ? jobMenu(chatId, job) : menu(chatId);
    }
    if (data === 'delyes') {
      const jobs = await loadJobs({ strict: true });
      const job = jobs.find((item) => item.slug === slug);
      await saveJobs(jobs.filter((item) => item.slug !== slug));
      refreshSite();
      await Promise.all((job?.images ?? []).map((image) => deletePhoto(image.src)));
      await setState(chatId, {});
      return menu(chatId, 'Smazáno. Ještě něco?');
    }
  }

  // Tlačítko ze staré zprávy, které už k rozdělané práci nepatří.
  return menu(chatId, 'Tohle tlačítko už neplatí. Co chceš udělat?');
}

async function onMessage(chatId: number, message: TgMessage, state: State) {
  const text = message.text?.trim() ?? '';
  if (['?', '/start', '/menu', 'menu'].includes(text.toLowerCase())) {
    await reset(chatId, state);
    return menu(chatId);
  }

  if (state.wait === 'photos' && state.mode) {
    const back = state.mode === 'edit' ? BACK_TO_PHOTOS : CANCEL;
    const hint = state.mode === 'add' ? state.draft?.car ?? '' : state.slug ?? '';
    const photo = await storePhoto(message, hint);
    if (!photo) return send(chatId, 'Tady potřebuju fotku. Pošli ji prosím jako obrázek.', [[back]]);
    const key = uploadKey(chatId, message.message_id);
    await jobsBlobStore().setJSON(key, photo);

    // Album přijde jako několik zpráv naráz. Odpoví jen ta, která dorazila
    // poslední, ať Dennisovi nepřijde pět stejných odpovědí.
    await new Promise((resolve) => setTimeout(resolve, ALBUM_SETTLE_MS));
    const uploads = await listUploads(chatId);
    if (uploads.at(-1)?.key !== key) return;
    return askUploadsDone(chatId, uploads.length, state);
  }

  if (state.wait && state.wait in FIELDS && text) {
    const field = state.wait as TextField;
    if (state.mode === 'add' && state.draft) {
      const draft = { ...state.draft };
      const problem = applyText(draft, field, text);
      if (problem) return send(chatId, problem, [[CANCEL]]);
      return askNext(chatId, { ...state, draft });
    }
    if (state.mode === 'edit' && state.slug) {
      const probe: Draft = {};
      const problem = applyText(probe, field, text);
      if (problem) return send(chatId, problem, [[CANCEL]]);
      return updateJob(chatId, state.slug, (job) => {
        const oldCar = job.car;
        Object.assign(job, probe);
        // Popisy fotek, které složil bot, přepíšeme na nové auto. Ručně psané necháme.
        if (field === 'car') {
          for (const image of job.images) {
            if (image.alt === photoAlt(oldCar, image.caption)) image.alt = photoAlt(job.car, image.caption);
          }
        }
      });
    }
  }

  if (state.wait) return send(chatId, 'Tomu nerozumím. Odpověz prosím na poslední otázku, nebo to zruš.', [[CANCEL]]);
  return send(chatId, 'Napiš <b>?</b> a ukážu ti, co všechno můžeš na webu upravit.');
}

export async function handleTelegramUpdate(update: TgUpdate) {
  const chatId = update.message?.chat.id ?? update.callback_query?.message?.chat.id;
  if (!chatId) return;
  if (!isAdmin(chatId)) {
    // Cizí člověk se dál nedostane. ID mu ukážeme, aby ho šlo případně přidat mezi správce.
    await send(chatId, `Tenhle bot je jen pro majitele servisu. Tvoje ID: ${chatId}`).catch(() => {});
    return;
  }

  try {
    const state = await getState(chatId);
    if (update.callback_query) {
      const { id, data, message } = update.callback_query;
      await tg('answerCallbackQuery', { callback_query_id: id }).catch(() => {});
      // Použitá tlačítka schováme, ať se na ně nedá kliknout podruhé.
      if (message) {
        await tg('editMessageReplyMarkup', { chat_id: chatId, message_id: message.message_id }).catch(() => {});
      }
      await onCallback(chatId, data ?? '', state);
    } else if (update.message) {
      await onMessage(chatId, update.message, state);
    }
  } catch (error) {
    console.error('Telegram bot:', error instanceof Error ? error.message : error);
    await send(chatId, 'Něco se nepovedlo a změna se neuložila. Zkus to prosím znovu, nebo napiš Milanovi.').catch(() => {});
  }
}
