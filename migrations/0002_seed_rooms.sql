-- Seed De Palms Hotel room categories and initial pricing (`dpb_` prefixed).
-- Inventory counts:
--   Super Deluxe: 16 physical rooms
--   Mini Deluxe: retired promo (is_active = 0); when enabled, shares up to 4 rooms from the 16-room Super Deluxe pool.
--   Royal: 4, Special: 1, Ambassadorial: 2, Presidential: 2.

INSERT OR IGNORE INTO dpb_room_categories (
  id, slug, name, description, bed_details, breakfast_included,
  total_inventory, parent_category_id, allocation_cap, is_active, sort_order
)
VALUES
  ('cat_super_deluxe', 'super-deluxe', 'Super Deluxe Room', 'A beautifully furnished room with everyday comfort and complimentary breakfast.', '1 single bed', 1, 16, NULL, NULL, 1, 2),
  ('cat_mini_deluxe', 'mini-deluxe', 'Mini Deluxe Room', 'A cozy, comfortable space for everyday rest. Note: No complimentary breakfast included.', '1 single bed', 0, 0, 'cat_super_deluxe', 4, 0, 1),
  ('cat_royal', 'royal', 'Royal Room', 'A spacious, well-appointed room for an elevated stay with complimentary breakfast.', '1 king-size bed', 1, 4, NULL, NULL, 1, 3),
  ('cat_special', 'special', 'Special Room', 'A polished setting designed for unhurried rest with complimentary breakfast.', '1 king-size bed', 1, 1, NULL, NULL, 1, 4),
  ('cat_ambassadorial', 'ambassadorial', 'Ambassadorial Room', 'An elegant retreat with refined furnishings, generous space and complimentary breakfast.', '1 king-size bed', 1, 2, NULL, NULL, 1, 5),
  ('cat_presidential', 'presidential', 'Presidential Room', 'A generous presidential suite for an expansive luxury stay with complimentary breakfast.', 'Optional One or Two bedrooms and a sitting room', 1, 2, NULL, NULL, 1, 6);

INSERT OR IGNORE INTO dpb_room_prices (id, room_category_id, normal_rate, discount_rate, active_rate_type, currency, is_active)
VALUES
  ('price_super_deluxe', 'cat_super_deluxe', 90000, NULL, 'normal', 'NGN', 1),
  ('price_mini_deluxe', 'cat_mini_deluxe', 60000, NULL, 'normal', 'NGN', 1),
  ('price_royal', 'cat_royal', 110000, NULL, 'normal', 'NGN', 1),
  ('price_special', 'cat_special', 130000, NULL, 'normal', 'NGN', 1),
  ('price_ambassadorial', 'cat_ambassadorial', 150000, NULL, 'normal', 'NGN', 1),
  ('price_presidential', 'cat_presidential', 250000, NULL, 'normal', 'NGN', 1);
