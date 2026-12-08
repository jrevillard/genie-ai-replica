// The pure chat-domain helper: which text is the user's question. Moved
// from the query-service suite with the helper itself.
const { pickUserText } = require('../../src/domain/chat/pick-user-text');

const logger = { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() };

describe('pickUserText', () => {
  it('prefers the explicit userQuestion field over the messages tail', () => {
    // Quick Help scenario: the dual-prompt mechanism leaves the long hidden
    // persona prompt as the last user message in `messages`, but the
    // frontend also sends the visibleText as `userQuestion`.
    const messages = [
      { role: 'assistant', content: 'Welcome! How can I assist you today?' },
      {
        role: 'user',
        content:
          'You are an expert Agricultural Extension Assistant for CENTA (Centro Nacional de Tecnología Agropecuaria y Forestal) in El Salvador...'
      },
      { role: 'assistant', content: '' }
    ];
    expect(pickUserText(messages, 'Quiero instrucciones paso a paso para sembrar maíz', logger)).toBe(
      'Quiero instrucciones paso a paso para sembrar maíz'
    );
  });

  it('falls back to the last user-role message when userQuestion is absent', () => {
    const messages = [
      { role: 'assistant', content: 'Welcome!' },
      { role: 'user', content: 'pasos para sembrar maiz' },
      { role: 'assistant', content: '...' }
    ];
    expect(pickUserText(messages, undefined, logger)).toBe('pasos para sembrar maiz');
  });

  it('skips an empty streaming placeholder tail and returns the last real user message', () => {
    // Defensive: legacy clients (or older builds that still push the empty
    // streaming bot into `messages`) must not have their queries.text
    // polluted by the placeholder.
    const messages = [
      { role: 'user', content: 'instrucciones para sembrar maiz' },
      { role: 'assistant', content: '' }
    ];
    expect(pickUserText(messages, undefined, logger)).toBe('instrucciones para sembrar maiz');
  });

  it('skips a whitespace-only userQuestion and falls back to messages', () => {
    const messages = [{ role: 'user', content: 'real question' }];
    expect(pickUserText(messages, '   ', logger)).toBe('real question');
  });

  it('returns an empty string when nothing usable is present', () => {
    expect(pickUserText([], undefined, logger)).toBe('');
    expect(pickUserText([{ role: 'assistant', content: '' }], undefined, logger)).toBe('');
    expect(pickUserText(undefined, undefined, logger)).toBe('');
  });

  it('rejects non-string userQuestion (object) and falls back to messages', () => {
    // Silent-failure-hunter finding: a non-string explicit would coerce to
    // "[object Object]" without the type guard. Reject and fall through.
    const messages = [{ role: 'user', content: 'real question' }];
    expect(pickUserText(messages, { foo: 'bar' }, logger)).toBe('real question');
  });

  it('rejects non-string userQuestion (number) and falls back to messages', () => {
    const messages = [{ role: 'user', content: 'real question' }];
    expect(pickUserText(messages, 42, logger)).toBe('real question');
  });

  it('rejects null userQuestion and falls back to messages', () => {
    const messages = [{ role: 'user', content: 'real question' }];
    expect(pickUserText(messages, null, logger)).toBe('real question');
  });

  it('trims leading/trailing whitespace from the returned userQuestion', () => {
    expect(pickUserText([], '  How do I plant corn?  ', logger)).toBe('How do I plant corn?');
  });

  it('trims leading/trailing whitespace from a fallback message content', () => {
    const messages = [{ role: 'user', content: '  How do I plant corn?  ' }];
    expect(pickUserText(messages, undefined, logger)).toBe('How do I plant corn?');
  });
});
