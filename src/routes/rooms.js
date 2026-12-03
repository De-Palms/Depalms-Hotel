import { getRoomAvailability, listRoomsWithPrices } from '../services/rooms.js';
import { errorJson, json, readJsonBody } from '../utils/http.js';

export async function handleRoomsRoute(request, env, pathname) {
  if (!env.DB) {
    return errorJson('Database binding is not configured.', 503, 'DB_UNAVAILABLE');
  }

  if (pathname === '/api/rooms' && request.method === 'GET') {
    const rooms = await listRoomsWithPrices(env.DB);
    return json({ rooms });
  }

  if (pathname === '/api/rooms/prices' && request.method === 'GET') {
    const rooms = await listRoomsWithPrices(env.DB, { includeInactive: true });
    return json({
      currency: 'NGN',
      rooms: rooms.map((r) => ({
        id: r.id,
        slug: r.slug,
        name: r.name,
        isActive: r.isActive && r.totalInventory > 0,
        normalRate: r.normalRate,
        discountRate: r.discountRate,
        activeRateType: r.activeRateType,
        effectiveRate: r.effectiveRate,
        formattedNormalRate: r.formattedNormalRate,
        formattedDiscountRate: r.formattedDiscountRate,
        formattedEffectiveRate: r.formattedEffectiveRate,
        breakfastIncluded: r.breakfastIncluded,
        updatedAt: r.priceUpdatedAt,
      })),
    });
  }

  if (pathname === '/api/rooms/availability' && request.method === 'POST') {
    const body = await readJsonBody(request);
    if (!body) return errorJson('Invalid JSON payload.', 400);

    try {
      const result = await getRoomAvailability(
        env.DB,
        body.checkIn,
        body.checkOut,
        body.roomCategory || body.categorySlug || null
      );
      return json(result);
    } catch (err) {
      return errorJson(err.message, 400, 'AVAILABILITY_ERROR');
    }
  }

  return null;
}
