import { calculateNights, formatNaira, todayInLagos } from '../utils/http.js';

function mapRoomRow(row) {
  const normalRate = Number(row.normal_rate);
  const discountRate = row.discount_rate != null ? Number(row.discount_rate) : null;
  const isDiscountActive =
    row.active_rate_type === 'discount' &&
    Number.isFinite(discountRate) &&
    discountRate > 0 &&
    discountRate < normalRate;
  const effectiveRate = isDiscountActive ? discountRate : normalRate;

  const poolTotal = row.parent_total_inventory != null
    ? Number(row.parent_total_inventory)
    : Number(row.total_inventory);
  const allocationCap = row.allocation_cap != null ? Number(row.allocation_cap) : null;
  const maxBookableCapacity =
    row.parent_category_id && allocationCap != null
      ? Math.min(poolTotal, allocationCap)
      : poolTotal;

  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    bedDetails: row.bed_details,
    breakfastIncluded: Boolean(row.breakfast_included),
    totalInventory: Number(row.total_inventory),
    poolTotalInventory: poolTotal,
    parentCategoryId: row.parent_category_id || null,
    allocationCap,
    maxBookableCapacity,
    isActive: Boolean(row.is_active),
    sortOrder: Number(row.sort_order),
    currency: row.currency || 'NGN',
    normalRate,
    discountRate,
    activeRateType: isDiscountActive ? 'discount' : 'normal',
    effectiveRate,
    formattedNormalRate: formatNaira(normalRate),
    formattedDiscountRate: discountRate ? formatNaira(discountRate) : null,
    formattedEffectiveRate: formatNaira(effectiveRate),
    priceUpdatedAt: row.price_updated_at || row.updated_at,
  };
}

export async function listRoomsWithPrices(db, { includeInactive = false } = {}) {
  const whereClause = includeInactive
    ? ''
    : 'WHERE rc.is_active = 1 AND COALESCE(parent.total_inventory, rc.total_inventory) > 0';

  const result = await db
    .prepare(
      `SELECT
         rc.id, rc.slug, rc.name, rc.description, rc.bed_details,
         rc.breakfast_included, rc.total_inventory, rc.parent_category_id, rc.allocation_cap,
         rc.is_active, rc.sort_order, rc.updated_at,
         parent.total_inventory AS parent_total_inventory,
         rp.normal_rate, rp.discount_rate, rp.active_rate_type, rp.currency, rp.updated_at AS price_updated_at
       FROM dpb_room_categories rc
       LEFT JOIN dpb_room_categories parent ON parent.id = rc.parent_category_id
       JOIN dpb_room_prices rp ON rp.room_category_id = rc.id AND rp.is_active = 1
       ${whereClause}
       ORDER BY rc.sort_order ASC`
    )
    .all();

  return (result.results || []).map(mapRoomRow);
}

let activeRoomsCache = { data: null, expiresAt: 0 };

export function invalidateRoomsCache() {
  activeRoomsCache = { data: null, expiresAt: 0 };
}

export async function getCachedRoomsWithPrices(db, ttlMs = 60000) {
  const now = Date.now();
  if (activeRoomsCache.data && now < activeRoomsCache.expiresAt) {
    return activeRoomsCache.data;
  }
  const rooms = await listRoomsWithPrices(db);
  activeRoomsCache = { data: rooms, expiresAt: now + ttlMs };
  return rooms;
}

export async function getRoomAvailability(db, checkIn, checkOut, categorySlug = null, excludeReservationId = null, allowPastCheckIn = false) {
  const nights = calculateNights(checkIn, checkOut);
  if (!nights) {
    throw new Error('Invalid check-in or check-out date range.');
  }

  const today = todayInLagos();
  if (!allowPastCheckIn && checkIn < today) {
    throw new Error('Check-in date cannot be in the past.');
  }

  const excludeClause = excludeReservationId ? 'AND r.id != ?' : '';
  const params = excludeReservationId
    ? [checkOut, checkIn, excludeReservationId, checkOut, checkIn, excludeReservationId]
    : [checkOut, checkIn, checkOut, checkIn];
  let slugFilter = '';
  if (categorySlug) {
    slugFilter = 'AND (rc.slug = ? OR LOWER(rc.name) = LOWER(?))';
    params.push(categorySlug, categorySlug);
  }

  const result = await db
    .prepare(
      `SELECT
         rc.id, rc.slug, rc.name, rc.description, rc.bed_details,
         rc.breakfast_included, rc.total_inventory, rc.parent_category_id, rc.allocation_cap,
         rc.is_active, rc.sort_order, rc.updated_at,
         parent.total_inventory AS parent_total_inventory,
         rp.normal_rate, rp.discount_rate, rp.active_rate_type, rp.currency, rp.updated_at AS price_updated_at,
         COALESCE((
           SELECT SUM(rr.quantity)
           FROM dpb_reservation_rooms rr
           JOIN dpb_reservations r ON r.id = rr.reservation_id
           WHERE rr.room_category_id = rc.id
             AND (
               r.status IN ('confirmed', 'modified', 'manual_review')
               OR (r.status = 'pending_payment' AND (r.hold_expires_at IS NULL OR r.hold_expires_at > datetime('now')))
             )
             AND r.check_in_date < ?
             AND r.check_out_date > ?
             ${excludeClause}
         ), 0) AS own_reserved_count,
         COALESCE((
           SELECT SUM(rr.quantity)
           FROM dpb_reservation_rooms rr
           JOIN dpb_reservations r ON r.id = rr.reservation_id
           JOIN dpb_room_categories pool_rc ON pool_rc.id = rr.room_category_id
           WHERE (
               pool_rc.id = COALESCE(rc.parent_category_id, rc.id)
               OR pool_rc.parent_category_id = COALESCE(rc.parent_category_id, rc.id)
             )
             AND (
               r.status IN ('confirmed', 'modified', 'manual_review')
               OR (r.status = 'pending_payment' AND (r.hold_expires_at IS NULL OR r.hold_expires_at > datetime('now')))
             )
             AND r.check_in_date < ?
             AND r.check_out_date > ?
             ${excludeClause}
         ), 0) AS pool_reserved_count
       FROM dpb_room_categories rc
       LEFT JOIN dpb_room_categories parent ON parent.id = rc.parent_category_id
       JOIN dpb_room_prices rp ON rp.room_category_id = rc.id AND rp.is_active = 1
       WHERE rc.is_active = 1
         AND COALESCE(parent.total_inventory, rc.total_inventory) > 0
       ${slugFilter}
       ORDER BY rc.sort_order ASC`
    )
    .bind(...params)
    .all();

  const rooms = (result.results || []).map((row) => {
    const mapped = mapRoomRow(row);
    const ownReserved = Number(row.own_reserved_count || 0);
    const poolReserved = Number(row.pool_reserved_count || 0);
    const poolRemaining = Math.max(0, mapped.poolTotalInventory - poolReserved);

    const availableCount =
      mapped.parentCategoryId && mapped.allocationCap != null
        ? Math.max(0, Math.min(poolRemaining, mapped.allocationCap - ownReserved))
        : poolRemaining;

    return {
      ...mapped,
      reservedCount: mapped.parentCategoryId ? ownReserved : poolReserved,
      poolReservedCount: poolReserved,
      availableCount,
      isAvailable: availableCount > 0,
      nights,
      estimatedTotal: mapped.effectiveRate * nights,
      formattedEstimatedTotal: formatNaira(mapped.effectiveRate * nights),
    };
  });

  return { checkIn, checkOut, nights, rooms };
}
