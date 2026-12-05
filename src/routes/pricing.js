// Admin → Configuration → Packages & prices: the listing packages each seller type can buy, the
// "Feature this listing" boost and the VAT rate. Finance staff (finance.settings) change them.
// A payment keeps a copy of what it bought (services/payments.js), so changing or deleting a package
// never changes earlier payments; a package that has been bought can be switched off but not deleted.
import { Router } from 'express';
import { z } from 'zod';
import { Payment } from '../models/index.js';
import { ah, badRequest, notFound, parse } from '../lib/http.js';
import { requirePermission } from '../middleware/auth.js';
import { audit } from '../services/audit.js';
import { adminConfig, getConfig, updateConfig } from '../services/settings.js';
import { config as env } from '../config.js';
import { MAX_PLANS, PLAN_ROLES, pricingOf } from '../shared/site.js';

const r = Router();
r.use(requirePermission('finance.settings'));

const ROLE_NAMES = { seller: 'private sellers', agent: 'agents', dealer: 'dealers' };

const whole = (label, min, max) =>
  z.union([z.number(), z.string()]).transform((v, ctx) => {
    const n = Number(String(v).replace(/,/g, '').trim());
    if (String(v).trim() === '' || !Number.isInteger(n) || n < min || n > max) {
      ctx.addIssue({ code: 'custom', message: `${label}: a whole number from ${min.toLocaleString('en-GB')} to ${max.toLocaleString('en-GB')}` });
      return z.NEVER;
    }
    return n;
  });
const Features = z
  .array(z.string().trim().min(2, 'Each feature needs at least 2 characters').max(60, 'Keep each feature to 60 characters'))
  .max(8, 'Up to 8 features')
  .default([]);

const Plan = z.object({
  name: z.string().trim().min(2, 'Give the package a name').max(40, 'Keep the name to 40 characters'),
  role: z.enum(PLAN_ROLES, { message: 'Choose who can buy it' }),
  price: whole('Price', 0, 100_000_000),
  validityDays: whole('Days listed', 7, 365),
  vehicles: whole('Vehicles', 1, 100),
  featuredDays: whole('Featured days', 0, 90).default(0),
  featuredSlots: whole('Featured slots', 0, 100).default(0),
  creditDays: whole('Use credits within', 30, 730).default(180),
  highlight: z.boolean().default(false),
  enabled: z.boolean().default(true),
  features: Features,
});

const current = async () => {
  const cfg = await getConfig();
  return { cfg, pricing: pricingOf(cfg, { vatRate: env.payments.vatRate }) };
};
/** Store the packages (plain objects, in order) and the boost/VAT as they are now. */
const save = (cfg, pricing, patch = {}) =>
  updateConfig({
    pricing: {
      vatRate: pricing.vatRate,
      plans: pricing.plans.map(({ id, name, role, price, validityDays, vehicles, featuredDays, featuredSlots, creditDays, highlight, enabled, features }) => ({
        id, name, role, price, validityDays, vehicles,
        ...(featuredDays ? { featuredDays } : {}),
        ...(vehicles > 1 ? { featuredSlots: featuredSlots || 0, creditDays: creditDays || 180 } : {}),
        ...(highlight ? { highlight: true } : {}),
        enabled, features,
      })),
      boost: { name: pricing.boost.name, price: pricing.boost.price, features: pricing.boost.features },
      ...patch,
    },
  });
const reply = (res, value, status = 200) => res.status(status).json({ pricing: adminConfig(value).pricing, config: adminConfig(value) });

/** Each seller type must always have something to buy, or they couldn't publish. */
function keepsOnePerRole(plans) {
  for (const role of PLAN_ROLES) {
    if (!plans.some((p) => p.role === role && p.enabled)) throw badRequest(`Keep at least one package switched on for ${ROLE_NAMES[role]}, or they can't publish listings.`);
  }
}
const tidy = (d) => ({ ...d, ...(d.vehicles === 1 ? { featuredSlots: 0 } : {}) });

r.get('/', ah(async (_req, res) => reply(res, (await current()).cfg)));

r.post(
  '/plans',
  ah(async (req, res) => {
    const d = tidy(parse(Plan, req.body));
    const { cfg, pricing } = await current();
    if (pricing.plans.length >= MAX_PLANS) throw badRequest(`Up to ${MAX_PLANS} packages. Delete or reuse one first.`);
    const plan = { id: `plan_${Date.now().toString(36)}`, ...d };
    pricing.plans.push(plan);
    const value = await save(cfg, pricing);
    await audit(req.user, { action: 'Added listing package', entityType: 'config', entityId: plan.id, note: `${plan.name} (${plan.role}) · TSh ${plan.price.toLocaleString('en-GB')}` });
    reply(res, value, 201);
  }),
);

r.patch(
  '/plans/:id',
  ah(async (req, res) => {
    const { cfg, pricing } = await current();
    const i = pricing.plans.findIndex((p) => p.id === req.params.id);
    if (i < 0) throw notFound('Package not found.');
    const before = pricing.plans[i];
    const d = tidy(parse(Plan.partial().strict(), req.body));
    const after = tidy({ ...before, ...d });
    pricing.plans[i] = after;
    keepsOnePerRole(pricing.plans);
    const value = await save(cfg, pricing);
    const changes = Object.fromEntries(Object.keys(d).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k])).map((k) => [k, [before[k], after[k]]]));
    await audit(req.user, { action: d.enabled === false && before.enabled ? 'Switched off listing package' : d.enabled && !before.enabled ? 'Switched on listing package' : 'Changed listing package', entityType: 'config', entityId: before.id, note: after.name, changes });
    reply(res, value);
  }),
);

r.delete(
  '/plans/:id',
  ah(async (req, res) => {
    const { cfg, pricing } = await current();
    const plan = pricing.plans.find((p) => p.id === req.params.id);
    if (!plan) throw notFound('Package not found.');
    if (await Payment.exists({ planId: plan.id })) throw badRequest(`"${plan.name}" has been bought, so it stays in payment history. Switch it off instead.`);
    pricing.plans = pricing.plans.filter((p) => p.id !== plan.id);
    keepsOnePerRole(pricing.plans);
    const value = await save(cfg, pricing);
    await audit(req.user, { action: 'Deleted listing package', entityType: 'config', entityId: plan.id, note: plan.name });
    reply(res, value);
  }),
);

r.post(
  '/plans/reorder',
  ah(async (req, res) => {
    const { ids } = parse(z.object({ ids: z.array(z.string()).max(MAX_PLANS) }), req.body);
    const { cfg, pricing } = await current();
    const byId = new Map(pricing.plans.map((p) => [p.id, p]));
    if (ids.length !== pricing.plans.length || !ids.every((id) => byId.has(id))) throw badRequest('The package list changed. Refresh and try again.');
    pricing.plans = ids.map((id) => byId.get(id));
    const value = await save(cfg, pricing);
    await audit(req.user, { action: 'Reordered listing packages', entityType: 'config', entityId: 'pricing' });
    reply(res, value);
  }),
);

r.put(
  '/boost',
  ah(async (req, res) => {
    const d = parse(
      z.object({
        name: z.string().trim().min(2, 'Give the boost a name').max(40, 'Keep the name to 40 characters'),
        price: whole('Price', 1, 100_000_000),
        featuredDays: whole('Featured days', 1, 90),
        features: Features,
      }),
      req.body,
    );
    const { cfg, pricing } = await current();
    const before = { name: pricing.boost.name, price: pricing.boost.price, featuredDays: pricing.boost.featuredDays };
    pricing.boost = { ...pricing.boost, name: d.name, price: d.price, features: d.features };
    await save(cfg, pricing);
    // How long a boost lasts is the platform's "featured days" setting (also used by admin features).
    const value = await updateConfig({ featuredDays: d.featuredDays });
    await audit(req.user, { action: 'Changed featured boost', entityType: 'config', entityId: 'feature-boost', note: `${d.name} · TSh ${d.price.toLocaleString('en-GB')} · ${d.featuredDays} days`, changes: { price: [before.price, d.price], featuredDays: [before.featuredDays, d.featuredDays] } });
    reply(res, value);
  }),
);

r.put(
  '/vat',
  ah(async (req, res) => {
    const { percent } = parse(
      z.object({
        percent: z.union([z.number(), z.string()]).transform((v, ctx) => {
          const n = Number(String(v).trim());
          if (String(v).trim() === '' || !Number.isFinite(n) || n < 0 || n > 50) {
            ctx.addIssue({ code: 'custom', message: 'VAT: a percentage from 0 to 50' });
            return z.NEVER;
          }
          return Math.round(n * 100) / 100;
        }),
      }),
      req.body,
    );
    const { cfg, pricing } = await current();
    const was = pricing.vatRate;
    pricing.vatRate = Math.round(percent * 100) / 10000;
    const value = await save(cfg, pricing);
    await audit(req.user, { action: 'Changed VAT rate', entityType: 'config', entityId: 'pricing', note: `${Math.round(was * 10000) / 100}% → ${percent}%`, changes: { vatRate: [was, pricing.vatRate] } });
    reply(res, value);
  }),
);

export default r;
