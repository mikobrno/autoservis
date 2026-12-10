/**
 * Jediné místo s názvem, kontakty a údaji o servisu. Nikde jinde v kódu se
 * název, telefon, e-mail, IČO ani adresa nesmí objevit natvrdo – viz CLAUDE.md.
 *
 * Název „DK Autoservis“ je zatím pracovní (může se změnit – zásoba volných
 * názvů je v docs/BRIEF.md §1). Přejmenování = úprava `tradeName`, `siteName`
 * a `siteUrl` tady, nic jiného.
 *
 * Dennis dělá v dílně sám, proto texty mluví v 1. osobě jednotného čísla.
 */
export const business = {
  tradeName: 'DK Autoservis',
  /** Iniciály v šestiúhelníku loga (max. 3 znaky). */
  monogram: 'DK',
  /** Název z Google profilu – kvůli konzistenci NAP (název, adresa, telefon). */
  googleName: 'DK Autoservis a Pneuservis',
  owner: 'Dennis Koribanič',
  ownerFirstName: 'Dennis',
  // Potvrdil Dennis 16. 11. 2026 (stejné číslo je na Google profilu). Platí i pro WhatsApp.
  phone: '+420 774 883 911',
  email: '', // TODO(podklady): e-mail pro poptávky
  ico: '30235685', // Poslal Dennis 23. 11. 2026, ověřeno v ARES.
  street: 'Palkovická 2204',
  city: 'Frýdek-Místek',
  postalCode: '738 01',
  country: 'CZ',
  /** Souřadnice z Google profilu (místo „DK Autoservis a Pneuservis“). */
  geo: { lat: 49.6614526, lng: 18.3328221 },
  instagram: 'dk_autoservis_',
  /** Pokud Dennis WhatsApp na tomhle čísle nepoužívá, nastavit na false – odkazy zmizí. */
  whatsapp: true, // Potvrzeno 16. 11. 2026: WhatsApp je na hlavním čísle.
  /** Z Dennisova ceníku na Google profilu: „Nejsme plátci DPH." */
  vatPayer: false,
};

/**
 * Otevírací doba – změnil Dennis 22. 11. 2026 (dřív Po–Pá 8–19, So 8–15 podle Google profilu).
 * Google profil má stejnou dobu (ověřeno 23. 11. 2026). Při změně upravit obojí.
 */
export const openingHours: Array<{ days: string; schemaDays: string[]; opens: string | null; closes: string | null }> = [
  { days: 'Po–Pá', schemaDays: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'], opens: '08:00', closes: '17:00' },
  { days: 'Sobota', schemaDays: ['Saturday'], opens: '09:00', closes: '12:00' },
  { days: 'Neděle', schemaDays: ['Sunday'], opens: null, closes: null },
];

export const formatHours = (opens: string | null, closes: string | null) =>
  opens && closes ? `${opens.replace(/^0/, '')}–${closes.replace(/^0/, '')}` : 'zavřeno';

/** Google profil – hodnocení a odkazy na recenze. */
export const google = {
  placeId: 'ChIJLyOX4fP3E0cRrmVonB1fySA',
  /**
   * Záložní hodnocení. Web si aktuální čísla stahuje z Googlu sám
   * (src/lib/googleRating.ts, klíč GOOGLE_PLACES_API_KEY), tyhle platí jen bez
   * klíče nebo při výpadku. Opsáno ručně, při přepsání aktualizovat i checkedAt.
   */
  rating: 4.9,
  reviewCount: 15,
  checkedAt: '2026-12-10',
};

export const googleReviewsUrl = `https://search.google.com/local/reviews?placeid=${google.placeId}`;
export const googleWriteReviewUrl = `https://search.google.com/local/writereview?placeid=${google.placeId}`;
export const googleMapsUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
  `${business.googleName}, ${business.street}, ${business.city}`,
)}&query_place_id=${google.placeId}`;
export const googleDirectionsUrl = `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(
  `${business.street}, ${business.postalCode} ${business.city}`,
)}&destination_place_id=${google.placeId}`;
export const googleMapsEmbedUrl = `https://maps.google.com/maps?q=${business.geo.lat},${business.geo.lng}&z=16&hl=cs&output=embed`;

export const instagramUrl = `https://www.instagram.com/${business.instagram}/`;

/** Online kalendář (Reservio). Dokud je prázdný, web místo kalendáře nabídne formulář, WhatsApp a telefon. */
export const bookingUrl = ''; // TODO(podklady): odkaz na Reservio, např. https://dk-autoservis.reservio.com

export const siteUrl = 'https://autoservisdk.cz';
export const siteName = 'DK Autoservis Frýdek-Místek';

export const fullAddress = `${business.street}, ${business.postalCode} ${business.city}`;

export const telHref = (phone: string) => `tel:${phone.replace(/\s/g, '')}`;

/** WhatsApp odkaz s předvyplněnou zprávou (wa.me chce číslo bez + a mezer). */
export const waHref = (text = 'Dobrý den, ') =>
  `https://wa.me/${business.phone.replace(/[^\d]/g, '')}?text=${encodeURIComponent(text)}`;

export const mailHref = (email: string) => `mailto:${email}`;
