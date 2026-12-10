'use client';

import Image from 'next/image';
import { useRef, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';

export type GalleryPhoto = { src: string; alt: string; caption?: string };

const FRAME = 'relative aspect-[3/4] overflow-hidden rounded-[var(--radius-card-lg)] bg-steel';
const SIZES = '(min-width: 1024px) 40vw, 100vw';

/**
 * Fotky zakázky na detailu. Jedna fotka = obyčejný obrázek. Víc fotek = pás,
 * který jde na mobilu posouvat prstem (CSS scroll-snap, žádná knihovna),
 * na počítači šipkami, náhledy pod fotkou nebo klávesami ← → (pás jde zaměřit).
 * Bez JavaScriptu se pás posouvá pořád, jen šipky a náhledy nereagují.
 */
export default function JobGallery({ photos }: { photos: GalleryPhoto[] }) {
  const track = useRef<HTMLDivElement>(null);
  const [current, setCurrent] = useState(0);
  const count = photos.length;

  if (count === 1) {
    const [photo] = photos;
    return (
      <figure className={FRAME}>
        <Image src={photo.src} alt={photo.alt} fill priority sizes={SIZES} className="object-cover" />
        {photo.caption && <Caption text={photo.caption} />}
      </figure>
    );
  }

  const onScroll = () => {
    const el = track.current;
    if (el) setCurrent(Math.round(el.scrollLeft / el.clientWidth));
  };

  const go = (index: number) => {
    const el = track.current;
    if (!el) return;
    const target = Math.max(0, Math.min(count - 1, index));
    const smooth = !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollTo({ left: target * el.clientWidth, behavior: smooth ? 'smooth' : 'auto' });
  };

  const arrow =
    'absolute top-1/2 grid h-11 w-11 -translate-y-1/2 place-items-center rounded-full bg-ink/75 text-white transition hover:bg-ink disabled:pointer-events-none disabled:opacity-0';

  return (
    <div>
      <div className={FRAME}>
        <div
          ref={track}
          onScroll={onScroll}
          tabIndex={0}
          role="region"
          aria-roledescription="galerie"
          aria-label={`Fotky zakázky, ${count} ${count < 5 ? 'fotky' : 'fotek'}`}
          className="flex h-full snap-x snap-mandatory overflow-x-auto overscroll-x-contain outline-none [scrollbar-width:none] focus-visible:ring-4 focus-visible:ring-inset focus-visible:ring-amber [&::-webkit-scrollbar]:hidden"
        >
          {photos.map((photo, index) => (
            <figure
              key={photo.src}
              role="group"
              aria-roledescription="fotka"
              aria-label={`${index + 1} z ${count}`}
              className="relative h-full w-full shrink-0 snap-center snap-always"
            >
              <Image
                src={photo.src}
                alt={photo.alt}
                fill
                priority={index === 0}
                sizes={SIZES}
                className="object-cover"
              />
              {photo.caption && <Caption text={photo.caption} />}
            </figure>
          ))}
        </div>

        <span
          aria-hidden="true"
          className="pointer-events-none absolute right-4 top-4 rounded-md bg-ink/85 px-2.5 py-1 text-sm font-semibold tabular-nums text-white"
        >
          {current + 1} / {count}
        </span>
        <button
          type="button"
          onClick={() => go(current - 1)}
          disabled={current === 0}
          aria-label="Předchozí fotka"
          className={`${arrow} left-3`}
        >
          <ChevronLeft className="h-6 w-6" aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={() => go(current + 1)}
          disabled={current === count - 1}
          aria-label="Další fotka"
          className={`${arrow} right-3`}
        >
          <ChevronRight className="h-6 w-6" aria-hidden="true" />
        </button>
      </div>

      <div className="mt-3 flex gap-2 overflow-x-auto pb-1 [scrollbar-width:thin]">
        {photos.map((photo, index) => (
          <button
            key={photo.src}
            type="button"
            onClick={() => go(index)}
            aria-label={`Fotka ${index + 1}${photo.caption ? `: ${photo.caption}` : ''}`}
            aria-current={index === current ? 'true' : undefined}
            className={`relative aspect-[3/4] w-14 shrink-0 overflow-hidden rounded-lg ring-2 transition sm:w-16 ${
              index === current ? 'ring-amber' : 'opacity-60 ring-transparent hover:opacity-100'
            }`}
          >
            <Image src={photo.src} alt="" fill sizes="64px" className="object-cover" />
          </button>
        ))}
      </div>
    </div>
  );
}

function Caption({ text }: { text: string }) {
  return (
    <figcaption className="absolute bottom-4 left-4 max-w-[calc(100%-2rem)] rounded-md bg-ink/85 px-2.5 py-1 font-display text-sm font-bold uppercase tracking-wide text-white">
      {text}
    </figcaption>
  );
}
