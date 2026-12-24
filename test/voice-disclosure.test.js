const test = require('node:test');
const assert = require('node:assert/strict');

const {
  VOICE_DISCLOSURE_KEY,
  VOICE_DISCLOSURE_TEXT,
  confirmVoiceDisclosure,
  hasVoiceDisclosureAcknowledgement,
} = require('../frontend/src/lib/voiceDisclosure.js');

function storage() {
  const values = new Map();
  return {
    getItem: (key) => values.get(key) || null,
    setItem: (key, value) => values.set(key, value),
  };
}

test('voice disclosure names Edge TTS, outbound text, and bounded local cache', () => {
  assert.match(VOICE_DISCLOSURE_TEXT, /Microsoft Edge/);
  assert.match(VOICE_DISCLOSURE_TEXT, /20 MiB/);
  assert.match(VOICE_DISCLOSURE_TEXT, /200/);
  assert.match(VOICE_DISCLOSURE_TEXT, /voice-cache/);
});

test('first enable requires acknowledgement and remembers it', () => {
  const saved = storage();
  let prompts = 0;
  assert.equal(hasVoiceDisclosureAcknowledgement(saved), false);
  assert.equal(
    confirmVoiceDisclosure(() => {
      prompts += 1;
      return false;
    }, saved),
    false
  );
  assert.equal(prompts, 1);
  assert.equal(
    confirmVoiceDisclosure(() => true, saved),
    true
  );
  assert.equal(saved.getItem(VOICE_DISCLOSURE_KEY), 'acknowledged');
  assert.equal(
    confirmVoiceDisclosure(() => {
      prompts += 1;
      return false;
    }, saved),
    true
  );
  assert.equal(prompts, 1);
});
