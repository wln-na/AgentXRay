const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

class WorkItemEventBus {
  constructor({ clock = () => Date.now() } = {}) {
    this.clock = clock;
    this.emitter = new EventEmitter();
    this.emitter.setMaxListeners(100);
  }

  subscribe(listener) {
    this.emitter.on('event', listener);
    return () => this.emitter.off('event', listener);
  }

  publish(type, payload = {}) {
    const event = {
      ...payload,
      event_id: `work-item-event-${crypto.randomUUID()}`,
      type,
      created_at: new Date(this.clock()).toISOString(),
    };
    this.emitter.emit('event', event);
    return event;
  }
}

module.exports = { WorkItemEventBus };
