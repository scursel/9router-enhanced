import { NextResponse } from "next/server";
import { FILTERS } from "./filters.js";
import { AI_PROVIDERS } from "@/shared/constants/providers.js";
import { fetchPublic } from "@/shared/utils/ssrfGuard.js";

export const dynamic = "force-dynamic";

// Only catalogs configured in the provider registry may be fetched — the
// caller-supplied `url` must match one exactly. Fetching goes through
// fetchPublic so every redirect hop is SSRF-validated.
const ALLOWED_CATALOG_URLS = new Set(
  Object.values(AI_PROVIDERS || {})
    .map((p) => p?.modelsFetcher?.url)
    .filter((u) => typeof u === "string" && u.length > 0),
);

export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const url = searchParams.get("url");
  const type = searchParams.get("type");

  if (!url || !type) {
    return NextResponse.json({ error: "Missing url or type" }, { status: 400 });
  }

  const filter = FILTERS[type];
  if (!filter) {
    return NextResponse.json({ error: "Unknown filter type" }, { status: 400 });
  }
  if (!ALLOWED_CATALOG_URLS.has(url)) {
    return NextResponse.json({ error: "Catalog URL not allowlisted" }, { status: 400 });
  }

  try {
    const res = await fetchPublic(url);
    if (!res.ok) {
      return NextResponse.json({ data: [] });
    }
    const json = await res.json();
    const raw = json.data ?? json.models ?? json;
    // Object-shaped catalogs (minimax-code's {providers:[…]}) ride in as a
    // single-element array so every filter keeps an array input contract.
    const data = filter(Array.isArray(raw) ? raw : typeof raw === "object" && raw !== null ? [raw] : []);
    return NextResponse.json({ data });
  } catch {
    return NextResponse.json({ data: [] });
  }
}
