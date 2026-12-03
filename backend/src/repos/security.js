/**
 * Security config repo — IP allowlist stored in the `security` collection.
 * Single document { _id: 'ip_allowlist', enabled, entries[] }.
 */
import crypto from 'node:crypto';
import { getDb } from './mongo.js';

const DOC_ID = 'ip_allowlist';
const col = () => getDb().collection('security');

const defaults = { enabled: false, entries: [] };

export const securityRepo = {
  async getAllowlist() {
    const doc = await col().findOne({ _id: DOC_ID });
    return doc ?? defaults;
  },

  async setEnabled(enabled, userId) {
    await col().updateOne(
      { _id: DOC_ID },
      { $set: { enabled: !!enabled, updatedAt: new Date(), updatedBy: userId }, $setOnInsert: { entries: [] } },
      { upsert: true },
    );
    return this.getAllowlist();
  },

  async addEntry(value, label, userId) {
    const id = crypto.randomUUID();
    await col().updateOne(
      { _id: DOC_ID },
      {
        $push: { entries: { id, value, label: label?.trim() || '', createdAt: new Date(), createdBy: userId } },
        $set: { updatedAt: new Date(), updatedBy: userId },
        $setOnInsert: { enabled: false },
      },
      { upsert: true },
    );
    return this.getAllowlist();
  },

  async removeEntry(entryId, userId) {
    await col().updateOne(
      { _id: DOC_ID },
      { $pull: { entries: { id: entryId } }, $set: { updatedAt: new Date(), updatedBy: userId } },
    );
    return this.getAllowlist();
  },
};
