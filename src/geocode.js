// Address text (as the caller said it) -> one place with coordinates.
export function createGeocoder(cfg, { fetchImpl = fetch } = {}) {
  return async function geocode(address) {
    const params = new URLSearchParams({
      address,
      key: cfg.googleMapsApiKey,
      region: cfg.geocodeRegion,
    });
    if (cfg.geocodeBounds) params.set("bounds", cfg.geocodeBounds);
    const res = await fetchImpl(`https://maps.googleapis.com/maps/api/geocode/json?${params}`);
    const body = await res.json().catch(() => ({}));
    if (body.status === "ZERO_RESULTS") return null;
    if (!res.ok || body.status !== "OK") {
      throw new Error(`Geocoding failed: ${body.status ?? res.status} ${body.error_message ?? ""}`.trim());
    }
    const r = body.results[0];
    return {
      address: r.formatted_address,
      lat: r.geometry.location.lat,
      lng: r.geometry.location.lng,
      placeId: r.place_id,
      // A street-level match is safe to send a car to; a city or zip is not.
      precise: ["ROOFTOP", "RANGE_INTERPOLATED"].includes(r.geometry.location_type) || (r.types ?? []).includes("establishment") || (r.types ?? []).includes("point_of_interest"),
    };
  };
}
