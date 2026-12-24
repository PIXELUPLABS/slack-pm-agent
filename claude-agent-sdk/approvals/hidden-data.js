import { deflateRawSync, inflateRawSync } from 'node:zlib';

/**
 * What a card or draft remembers is hidden metadata on its Slack message. Slack keeps 4,000 bytes of it. When there is
 * more, it keeps nothing at all and still posts the message as if all went well (measured 2026-12-24). A card would
 * forget everything, so long texts are stored packed, and what doesn't fit is never sent.
 */
const MAX_BYTES = 3900;

/** @param {string} text */
export const pack = (text) => deflateRawSync(text).toString('base64');

/** @param {string} packed */
export const unpack = (packed) => inflateRawSync(Buffer.from(packed, 'base64')).toString();

/** @param {{ event_type: string, event_payload: Record<string, any> }} metadata */
export const fits = (metadata) => Buffer.byteLength(JSON.stringify(metadata)) <= MAX_BYTES;
