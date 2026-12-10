import { google } from '@/lib/contact';

export type GoogleRatingData = { rating: number; reviewCount: number };

/** Jak často se hodnocení znovu stáhne z Googlu (stránky se pak přegenerují samy). */
const REFRESH_SECONDS = 60 * 60 * 6;

/**
 * Aktuální hodnocení z Google profilu přes Places API (New). Klíč je v proměnné
 * GOOGLE_PLACES_API_KEY na Netlify. Bez klíče, nebo když Google neodpoví, platí
 * ručně opsaná čísla z contact.ts (`google.rating`, `google.reviewCount`).
 *
 * Cena: pole rating/userRatingCount spadají pod „Place Details Enterprise“,
 * zdarma je 1 000 dotazů měsíčně. Odpověď se cachuje (REFRESH_SECONDS) a sdílí
 * napříč stránkami, takže jde o jednotky dotazů denně.
 */
export async function getGoogleRating(): Promise<GoogleRatingData> {
  const fallback = { rating: google.rating, reviewCount: google.reviewCount };
  const key = process.env.GOOGLE_PLACES_API_KEY;
  if (!key) return fallback;

  try {
    const request = fetch(`https://places.googleapis.com/v1/places/${google.placeId}`, {
      headers: { 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': 'rating,userRatingCount' },
      next: { revalidate: REFRESH_SECONDS, tags: ['google-rating'] },
    });
    // Pomalý Google nesmí zdržet vykreslení stránky.
    const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 4000));
    const response = await Promise.race([request, timeout]);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = (await response.json()) as { rating?: number; userRatingCount?: number };
    if (typeof data.rating !== 'number' || typeof data.userRatingCount !== 'number' || data.userRatingCount < 1) {
      return fallback;
    }
    return { rating: Math.round(data.rating * 10) / 10, reviewCount: data.userRatingCount };
  } catch (error) {
    console.error('Hodnocení z Googlu:', error instanceof Error ? error.message : error);
    return fallback;
  }
}
