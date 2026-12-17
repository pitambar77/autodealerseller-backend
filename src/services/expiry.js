// Listings whose paid period is over leave the marketplace by themselves (checked every 10 minutes).
// A live listing has an end date (`expiresAt`) set when its payment succeeds: publishing day + the
// package's listing days (60 by default). When that date passes the listing becomes "expired":
//   - buyers no longer see it (open pages update live; buyers who saved it are told),
//   - its payment no longer counts, so it must be paid again (Renew) to go live again,
//   - the seller gets a notification (bell and email) with a link to renew.
// Listings without an end date are never touched.
import { Vehicle } from '../models/index.js';
import { listingChanged, notifyAccount } from './notify.js';
import { vehiclePathOf } from './categories.js';
import { audit } from './audit.js';

export async function expireListings(now = new Date()) {
  const due = await Vehicle.find({ status: 'live', expiresAt: { $type: 'string', $lt: now.toISOString() } });
  let expired = 0;
  for (const v of due) {
    // Never touch a listing without a real, past end date, whatever the query returned.
    const end = Date.parse(v.expiresAt);
    if (v.status !== 'live' || Number.isNaN(end) || end > now.getTime()) continue;
    const before = v.toObject();
    v.set({ status: 'expired', paymentStatus: 'expired', featured: false, updatedAt: now.toISOString() });
    await v.save();
    expired += 1;
    vehiclePathOf(v)
      .then((path) => listingChanged(before, v.toObject(), path))
      .catch(() => {});
    await audit(null, { action: 'Listing expired', entityType: 'listing', entityId: v.id, note: `Its listing period ended on ${v.expiresAt}.`, changes: { status: ['live', 'expired'] } });
    const name = [v.year, v.make, v.model].filter(Boolean).join(' ');
    const base = { dealer: '/dealer', agent: '/agent' }[v.sellerRole] || '/seller';
    await notifyAccount(v.sellerId, {
      kind: 'listing_expired',
      title: `${name}: your listing has expired`,
      body: 'Its listing period is over, so buyers no longer see it. Renew it to put it back on the marketplace.',
      link: `${base}/listings`,
      refId: v.id,
    }).catch(() => {});
  }
  return expired;
}
