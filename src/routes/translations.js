// Admin → Website content → Translations: Swahili wording for texts admins wrote themselves (banner
// heading, popular-category tiles, packages, trust indicators…) and corrections to the website's built-in
// Swahili dictionary. Stored as config.translations = { sw: { 'English text': 'Swahili text' } } and sent
// to every visitor with the public configuration, so a change shows on the next page load.
import { Router } from 'express';
import { z } from 'zod';
import { ah, badRequest, parse } from '../lib/http.js';
import { requirePermission } from '../middleware/auth.js';
import { audit } from '../services/audit.js';
import { adminConfig, getConfig, updateConfig } from '../services/settings.js';

const r = Router();
r.use(requirePermission('content.manage'));

const LANGS = ['sw'];
const MAX_ENTRIES = 3000;
const MAX_TEXT = 2000;
const placeholders = (s) => (String(s).match(/\{\w+\}/g) || []).sort().join(',');
const clean = (s) => String(s ?? '').replace(/\r\n/g, '\n').trim();

const Entry = z.object({
  en: z.string().max(MAX_TEXT, `Keep each text to ${MAX_TEXT} characters`),
  text: z.string().max(MAX_TEXT, `Keep each translation to ${MAX_TEXT} characters`),
});
const Body = z.object({ lang: z.enum(LANGS).default('sw'), entries: z.array(Entry).max(MAX_ENTRIES, `Up to ${MAX_ENTRIES} translations`) });
const One = z.object({ lang: z.enum(LANGS).default('sw'), en: Entry.shape.en, text: Entry.shape.text });

const current = (cfg, lang) => ({ ...(cfg.translations?.[lang] || {}) });
const save = async (cfg, lang, map) => updateConfig({ translations: { ...(cfg.translations || {}), [lang]: map } });
const reply = (res, value, lang) => res.json({ lang, translations: adminConfig(value).translations?.[lang] || {}, config: adminConfig(value) });

function check(en, text) {
  if (!en) throw badRequest('Enter the English text.', { fields: { en: 'Required' } });
  if (text && placeholders(en) !== placeholders(text)) {
    throw badRequest('Keep the {placeholders} from the English text exactly as they are, e.g. {count}.', { fields: { text: 'Placeholders differ' } });
  }
}

// Add or change one translation (an empty text removes it, so the built-in wording is used again)
r.put(
  '/',
  ah(async (req, res) => {
    const d = parse(One, req.body);
    const en = clean(d.en);
    const text = clean(d.text);
    check(en, text);
    const cfg = await getConfig();
    const map = current(cfg, d.lang);
    const before = map[en];
    if (text) map[en] = text;
    else delete map[en];
    if (Object.keys(map).length > MAX_ENTRIES) throw badRequest(`Up to ${MAX_ENTRIES} translations.`);
    const value = await save(cfg, d.lang, map);
    await audit(req.user, {
      action: text ? (before ? 'Changed translation' : 'Added translation') : 'Removed translation',
      entityType: 'config',
      entityId: `translations.${d.lang}`,
      note: en.slice(0, 120),
      changes: { sw: [before ?? null, text || null] },
    });
    reply(res, value, d.lang);
  }),
);

// Replace every translation for a language (import)
r.post(
  '/import',
  ah(async (req, res) => {
    const d = parse(Body, req.body);
    const map = {};
    for (const e of d.entries) {
      const en = clean(e.en);
      const text = clean(e.text);
      if (!en || !text) continue;
      check(en, text);
      map[en] = text;
    }
    const cfg = await getConfig();
    const value = await save(cfg, d.lang, map);
    await audit(req.user, { action: 'Imported translations', entityType: 'config', entityId: `translations.${d.lang}`, note: `${Object.keys(map).length} texts` });
    reply(res, value, d.lang);
  }),
);

export default r;
